import crypto from "crypto";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { SpanStatusCode } from "@opentelemetry/api";
import type {
  BotInvocationPublic,
  BotInvocationProgressEventPublic,
  BotMessageQuote,
  BotRuntimeSnapshot,
  ChatMessage,
  ChatAttachment,
  WebhookPayload,
  WsServerEvent,
} from "@thechat/shared";
import { PgBossAsyncBus } from "../async";
import { AsyncWorkerRuntime } from "../async/worker";
import type { AsyncJobHandler, QueueCommand } from "../async/types";
import { db } from "../db";
import {
  botInvocations,
  bots,
  conversationParticipants,
  conversationThreads,
  conversations,
  messages,
  taskProjects,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema";
import { publishWsEventToUsers } from "../realtime";
import { hermesPromptFromParts, stripBotMention } from "./hermes";
import { ServiceError } from "./errors";
import { withSpan } from "../observability";
import { log } from "../logging";
import {
  botProgressRetentionMs,
  getBotProgressStore,
} from "./bot-progress-store";
import { createChatMessageSentV1 } from "../events/envelope";
import { enqueueDomainEvent } from "../events/outbox";
import { resolveMessageBotTargetIds } from "./message-bot-targets";
import { forwardSuffix } from "./message-forward";
import { botMessageQuote } from "./message-quotes";
import {
  canonicalizeMessageBody,
  messageBodyHasText,
  type MessageBody,
} from "./message-parts";
import { attachmentsByMessageIds } from "../attachments/public";
import { loadAttachmentConfig } from "../attachments/config";
import {
  assertIdempotentCommandMatches,
  attachReadyAttachments,
  findIdempotentMessage,
  rejectRetiredSendKey,
  recordReplyAwareUnreads,
} from "./messages";
import { requireConversationMutationAccess } from "./conversation-mutation-access";
import { recordThreadReply, threadSummaryForRoot } from "./message-threads";
import { toPublicConversationThread } from "./task-project-records";
import { vaultUnlockRequestSchema, vaultUnlockResolvedSchema, vaultUnlockResponseSchema, validateVaultPublicKey, VAULT_UNLOCK_PREVIEW } from "./vault-unlock";
import type { VaultUnlockResponse } from "@thechat/shared";
import { SECURE_INPUT_KINDS, maskedPromptExpiryTooFar, isStoredChatParts, type SecureInputResponse, type StoredChatPart } from "@thechat/shared";
import { secureInputRequestSchema, secureInputResolvedSchema, secureInputResponseSchema, secureInputError, secureInputNeedsBotOwner } from "./secure-input";

const botRuntimeLog = log.child({ component: "bot-runtime" });

export const BOT_QUEUE_NAME = "thechat:bots";
export const BOT_INVOKE_JOB_NAME = "bot.invoke";
export const HERMES_WEBHOOK_DELIVERY_JOB_NAME = "bot.hermes_webhook.deliver";
const MAX_THREAD_TITLE_LENGTH = 255;
const DEFAULT_HERMES_DISPATCH_TIMEOUT_MS = 2 * 60 * 1000;
/** Encrypted prompts relay synchronously; ordinary bot requests use the outbox. */
const HERMES_INTERACTION_TIMEOUT_MS = 5_000;
const HERMES_WEBHOOK_BODY_FIELD = "hermesWebhookBody";

type BotKind = "webhook" | "hermes";
type ConversationType = "direct" | "group";
type BotInvocationStatus = "queued" | "running" | "claimed" | "completed" | "failed" | "cancelled";

interface TriggerMessage {
  id: string;
  content: string;
  conversationId: string;
  threadId: string | null;
  senderId: string;
  senderName: string;
  createdAt: string;
  attachments: ChatAttachment[];
  targetBotIds: string[];
  automationDepth: number;
  domainEventId: string;
  correlationId: string;
}

interface TriggeredBot {
  botId: string;
  botUserId: string;
  kind: BotKind;
  webhookUrl: string | null;
  webhookSecret: string;
  botName: string;
  attachmentAccess: boolean;
}

interface ConversationRow {
  id: string;
  type: ConversationType;
  name: string | null;
  workspaceId: string | null;
}

interface BotInvokePayload {
  invocationId: string;
}

interface HermesWebhookDeliveryPayload {
  invocationId: string;
}

interface HermesPlatformProgressInput {
  authenticatedBotId: string;
  invocationId: string;
  botId?: string;
  conversationId?: string;
  type: string;
  status?: string | null;
  toolCallId?: string | null;
  toolName?: string | null;
  label?: string | null;
  preview?: string | null;
  payload?: Record<string, unknown> | null;
  occurredAt?: Date | null;
}

type HermesPlatformDeliveryMode = "polling" | "webhook";

interface HermesPlatformMessageTarget {
  invocation: typeof botInvocations.$inferSelect | null;
  bot: typeof bots.$inferSelect;
  botName: string;
  conversation: typeof conversations.$inferSelect;
  threadId: string | null;
  /** Answer in this reply thread: the trigger message was a thread reply. */
  parentMessageId: string | null;
}

/**
 * A bot answers where it was asked: a mention inside a reply thread is
 * answered in that thread (like Slack), and never leaks into the timeline.
 */
function invocationReplyRoot(
  loaded: NonNullable<Awaited<ReturnType<typeof loadInvocationContext>>>,
) {
  return loaded.triggerMessage.parentMessageId ?? null;
}

let asyncBus: PgBossAsyncBus | null = null;
let botWorker: AsyncWorkerRuntime | null = null;
let botWorkerStartPromise: Promise<AsyncWorkerRuntime> | null = null;

function recordFromJson(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function hermesCompletionType(responseJson: Record<string, unknown>) {
  const completion = responseJson.completion;
  if (!completion || typeof completion !== "object" || Array.isArray(completion)) return null;
  const type = (completion as Record<string, unknown>).type;
  return typeof type === "string" ? type : null;
}

function hasHermesExecutionCompletion(responseJson: Record<string, unknown>) {
  return hermesCompletionType(responseJson) !== null || responseJson.silent === true;
}

function terminalProgressTypeForCompletion(responseJson: Record<string, unknown>) {
  const completionType = hermesCompletionType(responseJson);
  if (completionType === "failed") return "invocation.failed";
  if (completionType === "cancelled") return "invocation.cancelled";
  return "invocation.completed";
}

function terminalProgressTypeForInvocation(
  status: BotInvocationStatus,
  responseJson: Record<string, unknown>,
) {
  if (status === "failed") return "invocation.failed";
  if (status === "cancelled") return "invocation.cancelled";
  return terminalProgressTypeForCompletion(responseJson);
}

function nextAutomationContext(
  invocation: typeof botInvocations.$inferSelect | null,
  fallbackCorrelationId: string,
) {
  const request = recordFromJson(invocation?.requestJson);
  const storedDepth = request.automationDepth;
  const automationDepth =
    typeof storedDepth === "number" &&
    Number.isInteger(storedDepth) &&
    storedDepth >= 0
      ? storedDepth + 1
      : 1;
  return {
    automationDepth,
    correlationId:
      typeof request.correlationId === "string" && request.correlationId
        ? request.correlationId
        : fallbackCorrelationId,
  };
}

function normalizeHermesGeneratedTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
  if (!normalized) return null;
  return normalized.slice(0, MAX_THREAD_TITLE_LENGTH);
}

function titleFromProgressInput(input: HermesPlatformProgressInput): string | null {
  if (input.type !== "session.title") return null;
  return normalizeHermesGeneratedTitle(input.payload?.title);
}

export function signWebhookPayload(body: string, secret: string, timestamp: number): string {
  const signedContent = `${timestamp}.${body}`;
  return crypto.createHmac("sha256", secret).update(signedContent).digest("hex");
}

/** Transient encrypted relay: deliberately no DB, inbox, queue or progress write. */
export async function submitHermesPlatformVaultUnlock(input: {
  userId: string; userType: "human" | "bot"; invocationId: string; eventId: string; response: VaultUnlockResponse;
}): Promise<{ok:true;duplicate:boolean}> {
  const reject = (status: number) => new ServiceError("Could not deliver the vault unlock response",status);
  if (input.userType !== "human") throw reject(403);
  const response = vaultUnlockResponseSchema.safeParse(input.response);
  if (!response.success) throw reject(400);
  const loaded = await loadInvocationContext(input.invocationId);
  if (!loaded) throw reject(404);
  if (loaded.triggerMessage.senderId !== input.userId || loaded.triggerSender.type !== "human") throw reject(403);
  await requireConversationParticipant(loaded.conversation.id,input.userId);
  await requireCurrentBotConversationAccess(loaded.conversation.id,loaded.bot.userId);
  if (loaded.bot.kind !== "hermes" || loaded.invocation.adapterKind !== "hermes") throw reject(400);
  if (interactionInvocationIsTerminal(loaded.invocation) || !["running","claimed"].includes(loaded.invocation.status)) throw reject(409);
  const events = await getBotProgressStore().listForConversation(loaded.conversation.id,[loaded.invocation.id]);
  const event = events.find(e => e.id === input.eventId && e.type === "vault.unlock.request" && e.invocationId === loaded.invocation.id && e.botId === loaded.bot.id && e.conversationId === loaded.conversation.id && e.threadId === resolveInvocationThreadId(loaded));
  if (!event) throw reject(404);
  const parsed = vaultUnlockRequestSchema.safeParse(event.payload);
  if (!parsed.success) throw reject(409);
  const request = parsed.data;
  validateVaultPublicKey(request.publicKeySpkiB64);
  if (request.requesterUserId !== input.userId || request.expiresAt <= Date.now() || maskedPromptExpiryTooFar(request.expiresAt, Date.parse(event.createdAt))) throw reject(409);
  if (events.some(e => e.invocationId === event.invocationId && e.botId === event.botId && e.type === "vault.unlock.resolved" && e.payload?.requestId === request.requestId && e.payload?.sessionKey === request.sessionKey)) throw reject(409);
  const webhookUrl = loaded.bot.webhookUrl;
  try { if (!webhookUrl || !["http:","https:"].includes(new URL(webhookUrl).protocol)) throw new Error(); }
  catch { throw reject(409); }
  const body = JSON.stringify({type:"thechat.hermes_platform.vault_unlock", interaction:{
    id:event.id,requestType:"vault.unlock.request",requestId:request.requestId,invocationId:loaded.invocation.id,conversationId:loaded.conversation.id,threadId:resolveInvocationThreadId(loaded),sessionKey:request.sessionKey,
    profileId:request.profileId,backend:"bitwarden",requesterUserId:input.userId,nonce:request.nonce,expiresAt:request.expiresAt,algorithm:request.algorithm,actorUserId:input.userId,
    ...response.data,
  }});
  const timestamp = Math.floor(Date.now()/1000);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(),HERMES_INTERACTION_TIMEOUT_MS);
  try {
    const upstream = await fetch(webhookUrl!, {method:"POST",redirect:"error",signal:controller.signal,headers:{"Content-Type":"application/json","Cache-Control":"no-store","X-Webhook-Timestamp":String(timestamp),"X-Webhook-Signature":signWebhookPayload(body,loaded.bot.webhookSecret,timestamp),"X-TheChat-Bot-Id":loaded.bot.id,"X-TheChat-Invocation-Id":loaded.invocation.id},body});
    if (!upstream.ok) throw reject(upstream.status === 409 ? 409 : 502);
    // Never reflect upstream text or extra properties (including diagnostic secrets).
    const ack: unknown = await upstream.json();
    if (!ack || typeof ack !== "object" || (ack as {ok?:unknown}).ok !== true || typeof (ack as {duplicate?:unknown}).duplicate !== "boolean") throw reject(502);
    return {ok:true,duplicate:(ack as {duplicate:boolean}).duplicate};
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw reject(controller.signal.aborted ? 504 : 502);
  } finally { clearTimeout(timeout); }
}

/** Ciphertext has a single memory-only HTTP hop; never put it on the durable outbox. */
export async function submitHermesPlatformSecureInput(input: {
  userId: string; userType: "human" | "bot"; invocationId: string; eventId: string; response: SecureInputResponse;
}): Promise<{ ok: true; duplicate: boolean }> {
  const reject = secureInputError;
  if (input.userType !== "human") throw reject(403);
  const response = secureInputResponseSchema.safeParse(input.response);
  if (!response.success) throw reject(400);
  const loaded = await loadInvocationContext(input.invocationId);
  if (!loaded) throw reject(404);
  if (loaded.triggerMessage.senderId !== input.userId || loaded.triggerSender.type !== "human") throw reject(403);
  await requireSecureInputHumanAccess(loaded.conversation.id, input.userId);
  await requireCurrentBotConversationAccess(loaded.conversation.id, loaded.bot.userId);
  if (loaded.bot.kind !== "hermes" || loaded.invocation.adapterKind !== "hermes") throw reject(400);
  if (interactionInvocationIsTerminal(loaded.invocation) || !["running", "claimed"].includes(loaded.invocation.status)) throw reject(409);
  const events = await getBotProgressStore().listForConversation(loaded.conversation.id, [loaded.invocation.id]);
  const event = events.find(e => e.id === input.eventId && e.type === "secure.input.request" && e.invocationId === loaded.invocation.id && e.botId === loaded.bot.id && e.conversationId === loaded.conversation.id && e.threadId === resolveInvocationThreadId(loaded));
  if (!event) throw reject(404);
  const parsed = secureInputRequestSchema.safeParse(event.payload);
  if (!parsed.success) throw reject(409);
  const request = parsed.data;
  if (request.requesterUserId !== input.userId) throw reject(403);
  if (secureInputNeedsBotOwner(request.promptKind) && loaded.bot.ownerId !== input.userId) throw reject(403);
  if (request.expiresAt <= Date.now() || maskedPromptExpiryTooFar(request.expiresAt, Date.parse(event.createdAt))) throw reject(409);
  if (events.some(e => e.invocationId === event.invocationId && e.botId === event.botId && e.type === "secure.input.resolved" && e.payload?.requestId === request.requestId && e.payload?.sessionKey === request.sessionKey)) throw reject(409);
  const webhookUrl = loaded.bot.webhookUrl;
  try { if (!webhookUrl || !["http:", "https:"].includes(new URL(webhookUrl).protocol)) throw new Error(); }
  catch { throw reject(409); }
  const { publicKeySpkiB64: _publicKey, ...context } = request;
  const body = JSON.stringify({ type: "thechat.hermes_platform.secure_input", interaction: {
    id: event.id, requestType: "secure.input.request", invocationId: loaded.invocation.id,
    conversationId: loaded.conversation.id, threadId: resolveInvocationThreadId(loaded),
    actorUserId: loaded.triggerMessage.senderId, ...context, ...response.data,
  } });
  const timestamp = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HERMES_INTERACTION_TIMEOUT_MS);
  try {
    const upstream = await fetch(webhookUrl!, { method: "POST", redirect: "error", signal: controller.signal,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Webhook-Timestamp": String(timestamp), "X-Webhook-Signature": signWebhookPayload(body, loaded.bot.webhookSecret, timestamp), "X-TheChat-Bot-Id": loaded.bot.id, "X-TheChat-Invocation-Id": loaded.invocation.id }, body });
    if (!upstream.ok) throw reject(upstream.status === 409 ? 409 : 502);
    const ack: unknown = await upstream.json();
    if (!ack || typeof ack !== "object" || (ack as { ok?: unknown }).ok !== true || typeof (ack as { duplicate?: unknown }).duplicate !== "boolean") throw reject(502);
    return { ok: true, duplicate: (ack as { duplicate: boolean }).duplicate };
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw reject(controller.signal.aborted ? 504 : 502);
  } finally { clearTimeout(timeout); }
}

function interactionInvocationIsTerminal(
  invocation: typeof botInvocations.$inferSelect,
) {
  return (
    invocation.status === "completed" ||
    invocation.status === "failed" ||
    invocation.status === "cancelled" ||
    hasHermesExecutionCompletion(recordFromJson(invocation.responseJson))
  );
}

export async function processMessageMentions(msg: TriggerMessage) {
  await withSpan(
    "bot.invocation.detect",
    {
      "thechat.automation_depth": msg.automationDepth,
    },
    async () => {
      if (msg.targetBotIds.length === 0) return;

      const triggeredBots = await db
        .select({
          botId: bots.id,
          botUserId: bots.userId,
          kind: bots.kind,
          webhookUrl: bots.webhookUrl,
          webhookSecret: bots.webhookSecret,
          attachmentAccess: bots.attachmentAccess,
          botName: users.name,
        })
        .from(bots)
        .innerJoin(users, eq(bots.userId, users.id))
        .innerJoin(
          conversationParticipants,
          and(
            eq(conversationParticipants.userId, bots.userId),
            eq(conversationParticipants.conversationId, msg.conversationId),
          ),
        )
        .where(inArray(bots.id, msg.targetBotIds));
      const routableBots = triggeredBots.filter(
        (bot) => bot.kind !== "webhook" || Boolean(bot.webhookUrl),
      );
      if (routableBots.length === 0) return;

      const [conversation] = await db
        .select({
          id: conversations.id,
          type: conversations.type,
          name: conversations.name,
          workspaceId: conversations.workspaceId,
        })
        .from(conversations)
        .where(eq(conversations.id, msg.conversationId))
        .limit(1);
      if (!conversation) {
        throw new Error(`Conversation ${msg.conversationId} does not exist`);
      }

      for (const bot of routableBots) {
        await enqueueBotInvocation({ bot, conversation, message: msg });
      }
    },
  );
}

export async function listConversationBotRuntime(conversationId: string, userId: string): Promise<BotRuntimeSnapshot> {
  return withSpan(
    "bot.runtime.list",
    {
      "messaging.system": "thechat",
    },
    async (span) => {
      await requireConversationParticipant(conversationId, userId);
      await failTimedOutHermesDispatchesForConversation(conversationId);

      const noTerminalExecution = and(
        sql`${botInvocations.responseJson}->'completion' IS NULL`,
        sql`COALESCE(${botInvocations.responseJson}->>'silent', 'false') <> 'true'`,
      );
      const legacyProgressCandidates = await db
        .select({ id: botInvocations.id })
        .from(botInvocations)
        .where(
          and(
            eq(botInvocations.conversationId, conversationId),
            eq(botInvocations.adapterKind, "hermes"),
            inArray(botInvocations.status, ["running", "claimed"]),
            gt(
              botInvocations.updatedAt,
              new Date(Date.now() - botProgressRetentionMs()),
            ),
            noTerminalExecution,
          ),
        );
      const events = await getBotProgressStore().listForConversation(
        conversationId,
        legacyProgressCandidates.map((invocation) => invocation.id),
      );
      const progressInvocationIds = Array.from(
        new Set(events.map((event) => event.invocationId)),
      );
      const durableWhere = or(
        eq(botInvocations.status, "queued"),
        and(
          eq(botInvocations.status, "running"),
          ne(botInvocations.adapterKind, "hermes"),
        ),
      );
      const activeWhere = progressInvocationIds.length > 0
        ? or(
            durableWhere,
            and(
              inArray(botInvocations.id, progressInvocationIds),
              notInArray(botInvocations.status, ["completed", "failed", "cancelled"]),
              noTerminalExecution,
            ),
          )
        : durableWhere;

      const activeInvocationRows = await db
        .select({
          id: botInvocations.id,
          botId: botInvocations.botId,
          botUserId: bots.userId,
          botName: users.name,
          botKind: bots.kind,
          requesterUserId: messages.senderId,
          conversationId: botInvocations.conversationId,
          threadId: botInvocations.threadId,
          triggerMessageId: botInvocations.triggerMessageId,
          responseMessageId: botInvocations.responseMessageId,
          adapterKind: botInvocations.adapterKind,
          status: botInvocations.status,
          externalRunId: botInvocations.externalRunId,
          requestJson: botInvocations.requestJson,
          responseJson: botInvocations.responseJson,
          error: botInvocations.error,
          startedAt: botInvocations.startedAt,
          completedAt: botInvocations.completedAt,
          createdAt: botInvocations.createdAt,
          updatedAt: botInvocations.updatedAt,
        })
        .from(botInvocations)
        .innerJoin(bots, eq(botInvocations.botId, bots.id))
        .innerJoin(users, eq(bots.userId, users.id))
        .innerJoin(messages, eq(botInvocations.triggerMessageId, messages.id))
        .where(
          and(
            eq(botInvocations.conversationId, conversationId),
            activeWhere,
          ),
        )
        .orderBy(desc(botInvocations.createdAt));

      const visibleInvocationIds = new Set(
        activeInvocationRows.map((invocation) => invocation.id),
      );
      const requesterByInvocation = new Map(activeInvocationRows.map(row => [row.id, row.requesterUserId]));
      // Revalidate current admission; never expose owner-only metadata after transfer.
      const visibleSecureEventIds = new Set<string>();
      for (const invocationId of new Set(events.filter(e => e.type.startsWith("secure.input.") && requesterByInvocation.get(e.invocationId) === userId).map(e => e.invocationId))) {
        const context = await loadInvocationContext(invocationId);
        if (!context || context.triggerSender.type !== "human") continue;
        try {
          await requireSecureInputHumanAccess(conversationId, userId);
          await requireCurrentBotConversationAccess(conversationId, context.bot.userId);
        } catch { continue; }
        for (const event of events.filter(e => e.invocationId === invocationId && e.type.startsWith("secure.input."))) {
          const original = event.type === "secure.input.request" ? event : await getBotProgressStore().findRequest?.(invocationId, "secure.input.request", String(event.payload?.requestId));
          const request = secureInputRequestSchema.safeParse(original?.payload);
          if (request.success && request.data.requesterUserId === userId && (!secureInputNeedsBotOwner(request.data.promptKind) || context.bot.ownerId === userId)) visibleSecureEventIds.add(event.id);
        }
      }
      const visibleEvents = events.filter((event) =>
        visibleInvocationIds.has(event.invocationId) &&
        (!event.type.startsWith("secure.input.") || visibleSecureEventIds.has(event.id)) &&
        (!(event.type.startsWith("vault.unlock.") || event.type.startsWith("secure.input.")) || requesterByInvocation.get(event.invocationId) === userId),
      );

      span.setAttribute("thechat.bot_runtime.active_invocations", activeInvocationRows.length);
      span.setAttribute("thechat.bot_runtime.progress_events", visibleEvents.length);

      return {
        invocations: activeInvocationRows.map((invocation) => {
          const publicInvocation = toPublicInvocation(invocation);
          return progressInvocationIds.includes(invocation.id)
            ? toProgressCompatibleInvocation(publicInvocation)
            : publicInvocation;
        }),
        events: visibleEvents,
      };
    },
  );
}

function hermesDispatchTimeoutMs() {
  const raw = process.env.HERMES_DISPATCH_TIMEOUT_MS;
  if (!raw) return DEFAULT_HERMES_DISPATCH_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_HERMES_DISPATCH_TIMEOUT_MS;
}

function formatTimeout(timeoutMs: number) {
  const seconds = Math.round(timeoutMs / 1000);
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

function hermesDispatchTimeoutCutoff(timeoutMs: number) {
  return new Date(Date.now() - timeoutMs);
}

export function currentHermesDispatchTimeoutCutoff() {
  return hermesDispatchTimeoutCutoff(hermesDispatchTimeoutMs());
}

/** Shared by channel, task and individual message deletion. */
export function botInvocationIsActive(hermesDispatchCutoff = currentHermesDispatchTimeoutCutoff()) {
  return or(
    and(
      eq(botInvocations.status, "queued"),
      or(
        ne(botInvocations.adapterKind, "hermes"),
        gt(botInvocations.createdAt, hermesDispatchCutoff),
      ),
    ),
    eq(botInvocations.status, "running"),
    and(
      eq(botInvocations.status, "claimed"),
      sql`NULLIF(${botInvocations.responseJson}->'completion'->>'type', '') IS NULL`,
      sql`COALESCE(${botInvocations.responseJson}->>'silent', 'false') <> 'true'`,
    ),
  );
}

function hermesDispatchTimedOut(createdAt: Date, timeoutMs: number) {
  return createdAt.getTime() <= Date.now() - timeoutMs;
}

function hermesDispatchTimeoutError(timeoutMs: number) {
  return new Error(
    `Hermes dispatch timed out after ${formatTimeout(timeoutMs)}; the gateway or worker did not claim the task.`,
  );
}

export async function failTimedOutHermesDispatchesForConversation(conversationId: string) {
  const timeoutMs = hermesDispatchTimeoutMs();
  const staleQueued = await db
    .select({ id: botInvocations.id })
    .from(botInvocations)
    .where(
      and(
        eq(botInvocations.conversationId, conversationId),
        eq(botInvocations.adapterKind, "hermes"),
        eq(botInvocations.status, "queued"),
        lte(botInvocations.createdAt, hermesDispatchTimeoutCutoff(timeoutMs)),
      ),
    );

  for (const invocation of staleQueued) {
    await failInvocation(invocation.id, hermesDispatchTimeoutError(timeoutMs), {
      onlyQueuedHermes: true,
    });
  }
}

async function failTimedOutHermesDispatchesForBot(botId: string) {
  const timeoutMs = hermesDispatchTimeoutMs();
  const staleQueued = await db
    .select({ id: botInvocations.id })
    .from(botInvocations)
    .where(
      and(
        eq(botInvocations.botId, botId),
        eq(botInvocations.adapterKind, "hermes"),
        eq(botInvocations.status, "queued"),
        lte(botInvocations.createdAt, hermesDispatchTimeoutCutoff(timeoutMs)),
      ),
    );

  for (const invocation of staleQueued) {
    await failInvocation(invocation.id, hermesDispatchTimeoutError(timeoutMs), {
      onlyQueuedHermes: true,
    });
  }
}

async function failHermesDispatchIfTimedOut(
  invocationId: string,
  timeoutMs = hermesDispatchTimeoutMs(),
  createdAt?: Date,
) {
  if (createdAt && !hermesDispatchTimedOut(createdAt, timeoutMs)) return false;
  if (!createdAt) {
    const [row] = await db
      .select({ createdAt: botInvocations.createdAt })
      .from(botInvocations)
      .where(
        and(
          eq(botInvocations.id, invocationId),
          eq(botInvocations.adapterKind, "hermes"),
          eq(botInvocations.status, "queued"),
        ),
      )
      .limit(1);
    if (!row || !hermesDispatchTimedOut(row.createdAt, timeoutMs)) return false;
  }

  return failInvocation(invocationId, hermesDispatchTimeoutError(timeoutMs), {
    onlyQueuedHermes: true,
  });
}

export async function startBotWorker(options: { concurrency?: number } = {}): Promise<AsyncWorkerRuntime> {
  if (botWorkerStartPromise) return botWorkerStartPromise;
  botWorkerStartPromise = (async () => {
    const runtime = new AsyncWorkerRuntime({ concurrency: options.concurrency });
    runtime.register(createBotInvokeHandler());
    runtime.register(createHermesWebhookDeliveryHandler());
    await runtime.start([BOT_QUEUE_NAME]);
    botWorker = runtime;
    return runtime;
  })();
  return botWorkerStartPromise;
}

export async function closeBotRuntimeForTests(): Promise<void> {
  await closeBotRuntime();
}

export async function closeBotRuntime(): Promise<void> {
  await botWorker?.close();
  asyncBus = null;
  botWorker = null;
  botWorkerStartPromise = null;
}

function createBotInvokeHandler(): AsyncJobHandler<BotInvokePayload> {
  return {
    queue: BOT_QUEUE_NAME,
    name: BOT_INVOKE_JOB_NAME,
    async handle(job, context) {

      await handleQueuedBotInvocation(job.message.payload.invocationId, context, job.attemptsMade + 1 >= job.maxAttempts);

    },
  };
}

function createHermesWebhookDeliveryHandler(): AsyncJobHandler<HermesWebhookDeliveryPayload> {
  return {
    queue: BOT_QUEUE_NAME,
    name: HERMES_WEBHOOK_DELIVERY_JOB_NAME,
    async handle(job, context) {
      const { invocationId } = job.message.payload;

      const isFinalAttempt = job.attemptsMade + 1 >= job.maxAttempts;
      await deliverHermesPlatformWebhookInvocation(invocationId, { failOnError: isFinalAttempt, signal:context.signal });

    },
  };
}

async function enqueueBotInvocation(input: {
  bot: TriggeredBot;
  conversation: ConversationRow;
  message: TriggerMessage;
}) {
  const invocation = await getOrCreateInvocation(input.bot, input.conversation, input.message);
  if (!invocation) return;
  await publishInvocationUpdate(invocation.id);
}

async function getOrCreateInvocation(
  bot: TriggeredBot,
  conversation: ConversationRow,
  message: TriggerMessage,
) {
  return db.transaction(async (tx) => {
    try {
      await requireConversationMutationAccess(
        tx,
        conversation.id,
        bot.botUserId,
      );
    } catch (error) {
      if (error instanceof ServiceError && error.status === 403) return null;
      throw error;
    }

    const inserted = await tx
      .insert(botInvocations)
      .values({
        botId: bot.botId,
        conversationId: conversation.id,
        threadId: message.threadId,
        triggerMessageId: message.id,
        adapterKind: bot.kind,
        status: "queued",
        requestJson: {
          messageId: message.id,
          threadId: message.threadId,
          messageContent: message.content,
          attachments: bot.attachmentAccess ? message.attachments : [],
          domainEventId: message.domainEventId,
          correlationId: message.correlationId,
          automationDepth: message.automationDepth,
          triggeredAt: new Date().toISOString(),
        },
      })
      .onConflictDoNothing({
        target: [botInvocations.botId, botInvocations.triggerMessageId],
      })
      .returning();

    if (inserted[0]) {
      // Invocation creation and dispatch have one commit point. Polling-only
      // Hermes invocations intentionally have no delivery job.
      if (bot.kind !== 'hermes' || bot.webhookUrl) {
        const command = bot.kind === 'hermes'
          ? createHermesWebhookDeliveryCommand(inserted[0].id, conversation.workspaceId, message.correlationId, message.domainEventId)
          : createBotInvokeCommand(inserted[0].id, conversation.workspaceId, message.correlationId, message.domainEventId);
        await getAsyncBus().enqueue(command, tx);
      }
      return inserted[0];
    }

    const [existing] = await tx
      .select()
      .from(botInvocations)
      .where(
        and(
          eq(botInvocations.botId, bot.botId),
          eq(botInvocations.triggerMessageId, message.id),
        ),
      )
      .limit(1);
    if (!existing) throw new Error("Failed to create bot invocation");
    return existing;
  });
}

function createBotInvokeCommand(
  invocationId: string,
  workspaceId: string | null,
  correlationId: string,
  causationId: string,
): QueueCommand<BotInvokePayload> {
  return {
    queue: BOT_QUEUE_NAME,
    name: BOT_INVOKE_JOB_NAME,
    jobId: `bot:invoke:${invocationId}`,
    attempts: 3,
    backoff: { type: "exponential", delay: 2_000 },
    removeOnComplete: { age: 7 * 24 * 60 * 60, count: 10_000 },
    removeOnFail: false,
    message: {
      id: crypto.randomUUID(),
      type: "bot.invoke.requested",
      version: 1,
      aggregate: { type: "bot_invocation", id: invocationId },
      actor: { type: "system", id: "thechat" },
      tenant: workspaceId ? { workspaceId } : undefined,
      correlationId,
      causationId,
      idempotencyKey: `bot-invocation:${invocationId}`,
      occurredAt: new Date().toISOString(),
      payload: { invocationId },
    },
  };
}

function createHermesWebhookDeliveryCommand(
  invocationId: string,
  workspaceId: string | null,
  correlationId: string,
  causationId: string,
): QueueCommand<HermesWebhookDeliveryPayload> {
  return {
    queue: BOT_QUEUE_NAME,
    name: HERMES_WEBHOOK_DELIVERY_JOB_NAME,
    jobId: `bot:hermes-webhook:${invocationId}`,
    attempts: 3,
    backoff: { type: "exponential", delay: 2_000 },
    removeOnComplete: { age: 7 * 24 * 60 * 60, count: 10_000 },
    removeOnFail: false,
    message: {
      id: crypto.randomUUID(),
      type: "bot.hermes_webhook_delivery.requested",
      version: 1,
      aggregate: { type: "bot_invocation", id: invocationId },
      actor: { type: "system", id: "thechat" },
      tenant: workspaceId ? { workspaceId } : undefined,
      correlationId,
      causationId,
      idempotencyKey: `bot-hermes-webhook-delivery:${invocationId}`,
      occurredAt: new Date().toISOString(),
      payload: { invocationId },
    },
  };
}

async function handleQueuedBotInvocation(invocationId: string, context: { signal?:AbortSignal }, finalAttempt:boolean) {
  const loaded = await loadInvocationContext(invocationId);
  if (!loaded) {

    return;
  }
  try {
    await requireCurrentBotConversationAccess(
      loaded.conversation.id,
      loaded.bot.userId,
    );
  } catch (error) {
    if (error instanceof ServiceError && error.status === 403) return;
    throw error;
  }
  if (
    loaded.invocation.status === "claimed" ||
    loaded.invocation.status === "completed" ||
    loaded.invocation.status === "failed" ||
    loaded.invocation.status === "cancelled"
  ) {
    return;
  }
  // pg-boss owns retry/lease fencing; a recovered running invocation must not
  // be silently acknowledged without delivering its webhook.

  const started = await markInvocationStatus(invocationId, "running", {
    startedAt: new Date(),
    error: null,
  });
  if (!started) return;
  await publishInvocationUpdate(invocationId);


  try {
    if (loaded.bot.kind !== "hermes") {
      await handleWebhookInvocation(invocationId, context.signal);
    }
  } catch (error: any) {
    if (finalAttempt) await failInvocation(invocationId, error);
    throw error;
  }
}

async function handleWebhookInvocation(invocationId: string, signal?:AbortSignal) {
  const loaded = await loadInvocationContext(invocationId);
  if (!loaded) throw new Error(`Bot invocation not found: ${invocationId}`);
  if (!loaded.bot.webhookUrl) throw new Error("Webhook bot does not have a webhook URL");

  const workspace = loaded.conversation.workspaceId
    ? await db
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .where(eq(workspaces.id, loaded.conversation.workspaceId))
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;

  const payload: WebhookPayload = {
    event: "mention",
    message: {
      id: loaded.triggerMessage.id,
      ...botDeliveryBody(loaded.triggerMessage),
      conversationId: loaded.triggerMessage.conversationId,
      threadId: loaded.triggerMessage.threadId,
      senderId: loaded.triggerMessage.senderId,
      senderName: loaded.triggerSender.name,
      quote: await botMessageQuote(loaded.triggerMessage.id),
      attachments: loaded.bot.attachmentAccess
        ? await messageAttachmentsForBotDelivery(loaded.triggerMessage.id)
        : [],
      createdAt: loaded.triggerMessage.createdAt.toISOString(),
    },
    conversation: {
      id: loaded.conversation.id,
      type: loaded.conversation.type,
      name: loaded.conversation.name,
      workspaceId: loaded.conversation.workspaceId,
    },
    workspace,
    bot: { id: loaded.bot.id, name: loaded.botName },
  };

  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signWebhookPayload(body, loaded.bot.webhookSecret, timestamp);

  const response = await fetch(loaded.bot.webhookUrl, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "X-Webhook-Timestamp": String(timestamp),
      "X-Webhook-Signature": signature,
      "X-TheChat-Invocation-Id": invocationId,
    },
    body,
  });

  if (!response.ok) {
    throw new Error(`Webhook failed with HTTP ${response.status}`);
  }

  await markInvocationStatus(invocationId, "completed", {
    completedAt: new Date(),
    responseJson: { status: response.status },
  });
  await publishInvocationUpdate(invocationId);
}

export interface HermesPlatformEvent {
  id: string;
  invocationId: string;
  chatId: string;
  chatType: "dm" | "group";
  threadId: string | null;
  sessionIntent?: Record<string, unknown>;
  /**
   * The project the task belongs to, so Hermes can find related tasks.
   * Absent when the event is not in a task or the task has no project.
   */
  project?: HermesPlatformProject;
  text: string;
  /** Quoted context, separate from the prompt and absent without a live quote. */
  quote?: BotMessageQuote;
  /**
   * Present for a "parts-v1" message: the ordered text and user references
   * (IDs plus label snapshots). `text` is the prompt with this bot removed.
   */
  contentFormat?: "parts-v1";
  parts?: StoredChatPart[];
  attachments: ChatAttachment[];
  messageId: string;
  sender: { id: string; name: string };
  bot: { id: string; userId: string; name: string };
  conversation: {
    id: string;
    type: ConversationType;
    name: string | null;
    workspaceId: string | null;
  };
}

export interface HermesPlatformProject {
  id: string;
  name: string;
  /** The task this event belongs to. */
  task: { id: string; title: string };
  /** Other tasks in the project, most recently active first. */
  otherTasks: Array<{ id: string; title: string; lastActivityAt: string }>;
  /** True when more tasks exist than `otherTasks` lists. */
  otherTasksTruncated: boolean;
}

const MAX_PROJECT_TASKS_IN_EVENT = 20;

async function loadHermesPlatformProject(
  conversationId: string,
  threadId: string | null,
): Promise<HermesPlatformProject | null> {
  if (!threadId) return null;
  const [current] = await db
    .select({
      id: conversationThreads.id,
      title: conversationThreads.title,
      projectId: taskProjects.id,
      projectName: taskProjects.name,
    })
    .from(conversationThreads)
    .innerJoin(
      taskProjects,
      and(
        eq(taskProjects.id, conversationThreads.projectId),
        eq(taskProjects.conversationId, conversationThreads.conversationId),
      ),
    )
    .where(
      and(
        eq(conversationThreads.id, threadId),
        eq(conversationThreads.conversationId, conversationId),
      ),
    )
    .limit(1);
  if (!current) return null;
  const others = await db
    .select({
      id: conversationThreads.id,
      title: conversationThreads.title,
      lastActivityAt: conversationThreads.lastActivityAt,
    })
    .from(conversationThreads)
    .where(
      and(
        eq(conversationThreads.conversationId, conversationId),
        eq(conversationThreads.projectId, current.projectId),
        ne(conversationThreads.id, current.id),
      ),
    )
    .orderBy(
      desc(conversationThreads.lastActivityAt),
      desc(conversationThreads.id),
    )
    .limit(MAX_PROJECT_TASKS_IN_EVENT + 1);
  return {
    id: current.projectId,
    name: current.projectName,
    task: { id: current.id, title: current.title },
    otherTasks: others.slice(0, MAX_PROJECT_TASKS_IN_EVENT).map((task) => ({
      id: task.id,
      title: task.title,
      lastActivityAt: task.lastActivityAt.toISOString(),
    })),
    otherTasksTruncated: others.length > MAX_PROJECT_TASKS_IN_EVENT,
  };
}

interface PreparedHermesPlatformEvent {
  event: HermesPlatformEvent;
  requestJson: Record<string, unknown>;
  createdAt: Date;
}

async function claimHermesPlatformInvocation(
  invocationId: string,
  deliveryMode: HermesPlatformDeliveryMode = "polling",
): Promise<HermesPlatformEvent | null> {
  const prepared = await prepareHermesPlatformEvent(invocationId, deliveryMode);
  if (!prepared) {
    await failInvocation(invocationId, new Error("Hermes invocation context is incomplete"));
    return null;
  }

  const timeoutMs = hermesDispatchTimeoutMs();
  if (await failHermesDispatchIfTimedOut(invocationId, timeoutMs, prepared.createdAt)) {
    return null;
  }

  // Resolve before consuming a polling claim, but never copy the quote into
  // requestJson (also visible in the run inspector) or the stored webhook body.
  const quote = deliveryMode === "polling" ? await botMessageQuote(prepared.event.messageId) : null;
  const now = new Date();
  const persistedRequestJson =
    deliveryMode === "webhook"
      ? {
          ...prepared.requestJson,
          [HERMES_WEBHOOK_BODY_FIELD]: JSON.stringify({
            type: "thechat.hermes_platform.event",
            event: prepared.event,
          }),
        }
      : prepared.requestJson;
  const claimed = await db.transaction(async (tx) => {
    try {
      await requireConversationMutationAccess(
        tx,
        prepared.event.conversation.id,
        prepared.event.bot.userId,
      );
    } catch (error) {
      if (!(error instanceof ServiceError) || error.status !== 403) throw error;
      await tx
        .update(botInvocations)
        .set({
          status: "cancelled",
          error: "Bot no longer has access to this conversation",
          completedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(botInvocations.id, invocationId),
            eq(botInvocations.status, "queued"),
          ),
        );
      return null;
    }

    const [row] = await tx
      .update(botInvocations)
      .set({
        status: deliveryMode === "polling" ? "claimed" : "running",
        startedAt: now,
        completedAt: deliveryMode === "polling" ? now : null,
        externalRunId: `thechat:${invocationId}`,
        error: null,
        requestJson: persistedRequestJson,
        updatedAt: now,
      })
      .where(
        and(
          eq(botInvocations.id, invocationId),
          eq(botInvocations.status, "queued"),
          eq(botInvocations.adapterKind, "hermes"),
          gt(botInvocations.createdAt, hermesDispatchTimeoutCutoff(timeoutMs)),
        ),
      )
      .returning({ id: botInvocations.id });
    return row ?? null;
  });
  if (!claimed) {
    await failHermesDispatchIfTimedOut(invocationId, timeoutMs);
    return null;
  }

  await publishInvocationUpdate(invocationId);
  return quote ? { ...prepared.event, quote } : prepared.event;
}

export async function claimHermesPlatformEvents(botId: string, limit = 10): Promise<HermesPlatformEvent[]> {
  return withSpan(
    "hermes_platform.events.claim",
    {
      "messaging.system": "thechat",
      "messaging.operation": "receive",
    },
    async (span) => {
      const cappedLimit = Math.max(1, Math.min(limit, 50));
      span.setAttribute("thechat.hermes_platform.events.limit", cappedLimit);
      await failTimedOutHermesDispatchesForBot(botId);
      const pending = await db
        .select({ id: botInvocations.id })
        .from(botInvocations)
        .innerJoin(bots, eq(botInvocations.botId, bots.id))
        .where(
          and(
            eq(botInvocations.status, "queued"),
            eq(botInvocations.adapterKind, "hermes"),
            eq(botInvocations.botId, botId),
            eq(bots.kind, "hermes"),
            gt(botInvocations.createdAt, hermesDispatchTimeoutCutoff(hermesDispatchTimeoutMs())),
          ),
        )
        .orderBy(asc(botInvocations.createdAt))
        .limit(cappedLimit);

      const events: HermesPlatformEvent[] = [];
      for (const row of pending) {
        const event = await claimHermesPlatformInvocation(row.id, "polling");
        if (event) events.push(event);
      }
      span.setAttribute("thechat.hermes_platform.events.count", events.length);
      return events;
    },
  );
}

type DeliveryMessage = Pick<typeof messages.$inferSelect, "content" | "contentFormat" | "parts" | "forwarded">;


function botDeliveryBody(message: DeliveryMessage) {
  const suffix = forwardSuffix(message.forwarded, message.content);
  const content = message.content + suffix;
  if (message.contentFormat !== "parts-v1") return { content };
  const parts = isStoredChatParts(message.parts) ? message.parts : [];
  return {
    content,
    contentFormat: "parts-v1" as const,
    parts: suffix ? [...parts, { type: "text" as const, text: suffix }] : parts,
  };
}

/**
 * What Hermes reads as the prompt. A "parts-v1" message drops the reference
 * to this bot and keeps line breaks; a legacy message strips the bot's name.
 * A message that is only the mention falls back to its readable content.
 */
function hermesPromptText(
  message: DeliveryMessage,
  botUserId: string,
  botName: string,
) {
  const comment = message.contentFormat === "parts-v1" && isStoredChatParts(message.parts)
    ? hermesPromptFromParts(message.parts, botUserId)
    : stripBotMention(message.content, botName);
  return (comment + forwardSuffix(message.forwarded, comment)) || message.content;
}

async function prepareHermesPlatformEvent(
  invocationId: string,
  deliveryMode: HermesPlatformDeliveryMode,
): Promise<PreparedHermesPlatformEvent | null> {
  const loaded = await loadInvocationContext(invocationId);
  if (!loaded || loaded.bot.kind !== "hermes") return null;

  const { content: messageContent, ...structuredFields } = botDeliveryBody(loaded.triggerMessage);
  const text = hermesPromptText(loaded.triggerMessage, loaded.bot.userId, loaded.botName);
  const attachmentMetadata = loaded.bot.attachmentAccess
    ? await messageAttachmentsForBotDelivery(loaded.triggerMessage.id)
    : [];
  const chatId = conversationChatId(loaded.conversation);
  const threadId = loaded.invocation.threadId ?? loaded.triggerMessage.threadId ?? null;
  const sessionIntent = loaded.thread?.branchPending
    ? {
        type: "branch",
        fromThreadId: loaded.thread.branchFromThreadId ?? null,
        title: loaded.thread.title,
      }
    : null;
  const project = await loadHermesPlatformProject(loaded.conversation.id, threadId);
  const requestJson = {
    ...recordFromJson(loaded.invocation.requestJson),
    platform: "thechat",
    deliveryMode,
    chatId,
    threadId,
    conversationId: loaded.conversation.id,
    botId: loaded.bot.id,
    ...(sessionIntent ? { sessionIntent } : {}),
    ...(project ? { projectId: project.id } : {}),
    messageId: loaded.triggerMessage.id,
    messageContent,
    ...structuredFields,
    text,
    attachments: attachmentMetadata,
    triggeredAt: loaded.triggerMessage.createdAt.toISOString(),
  };

  return {
    createdAt: loaded.invocation.createdAt,
    requestJson,
    event: {
      id: invocationId,
      invocationId,
      chatId,
      chatType: loaded.conversation.type === "direct" ? "dm" : "group",
      threadId,
      ...(sessionIntent ? { sessionIntent } : {}),
      ...(project ? { project } : {}),
      text,
      ...structuredFields,
      attachments: attachmentMetadata,
      messageId: loaded.triggerMessage.id,
      sender: {
        id: loaded.triggerMessage.senderId,
        name: loaded.triggerSender.name,
      },
      bot: {
        id: loaded.bot.id,
        userId: loaded.bot.userId,
        name: loaded.botName,
      },
      conversation: {
        id: loaded.conversation.id,
        type: loaded.conversation.type,
        name: loaded.conversation.name,
        workspaceId: loaded.conversation.workspaceId,
      },
    },
  };
}

async function deliverHermesPlatformWebhookInvocation(
  invocationId: string,
  options: { failOnError?: boolean; signal?:AbortSignal } = {},
): Promise<void> {
  await withSpan(
    "hermes_platform.webhook.deliver",
    {
      "messaging.system": "thechat",
      "messaging.destination.kind": "hermes_platform_webhook",
    },
    async (span) => {
      const initial = await loadInvocationContext(invocationId);
      if (!initial || initial.bot.kind !== "hermes") {
        span.setAttribute("thechat.hermes_platform.delivery_status", "skipped");
        return;
      }
      if (
        initial.invocation.status === "claimed" ||
        initial.invocation.status === "completed" ||
        initial.invocation.status === "cancelled"
      ) {
        span.setAttribute("thechat.hermes_platform.delivery_status", "already_finished");
        return;
      }
      if (initial.invocation.status === "failed") {
        span.setAttribute("thechat.hermes_platform.delivery_status", "already_failed");
        return;
      }
      if (
        initial.invocation.status === "running" &&
        getHermesPlatformDeliveryMode(initial.invocation.requestJson) !== "webhook"
      ) {
        span.setAttribute("thechat.hermes_platform.delivery_status", "already_claimed");
        return;
      }
      if (!initial.bot.webhookUrl) {
        const error = new Error("Hermes webhook URL is not configured");
        span.recordException(error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        await failInvocation(invocationId, error);
        span.setAttribute("thechat.hermes_platform.delivery_status", "missing_webhook_url");
        return;
      }

      let body: string | null = null;
      if (initial.invocation.status === "running") {
        body = storedHermesWebhookBody(initial.invocation.requestJson);
        if (!body) {
          // Compatibility for an invocation claimed by a pre-fix worker. New
          // claims persist the body before any delivery attempt.
          const prepared = await prepareHermesPlatformEvent(invocationId, "webhook");
          if (prepared) {
            body = JSON.stringify({
              type: "thechat.hermes_platform.event",
              event: prepared.event,
            });
            await db
              .update(botInvocations)
              .set({
                requestJson: {
                  ...prepared.requestJson,
                  [HERMES_WEBHOOK_BODY_FIELD]: body,
                },
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(botInvocations.id, invocationId),
                  eq(botInvocations.status, "running"),
                ),
              );
          }
        }
      } else {
        const event = await claimHermesPlatformInvocation(invocationId, "webhook");
        if (event) {
          const claimed = await loadInvocationContext(invocationId);
          body =
            storedHermesWebhookBody(claimed?.invocation.requestJson) ??
            JSON.stringify({ type: "thechat.hermes_platform.event", event });
        }
      }
      if (!body) {
        span.setAttribute("thechat.hermes_platform.delivery_status", "claim_missed");
        return;
      }

      const loaded = await loadInvocationContext(invocationId);
      if (!loaded?.bot.webhookUrl) {
        const error = new Error("Hermes webhook URL is not configured");
        span.recordException(error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        await failInvocation(invocationId, error);
        span.setAttribute("thechat.hermes_platform.delivery_status", "missing_webhook_url");
        return;
      }

      try {
        // Only the quote is live across attempts: a deleted source must not
        // reappear on retry. Everything else uses the originally claimed bytes.
        const quote = await botMessageQuote(loaded.triggerMessage.id);
        if (quote) {
          const payload = JSON.parse(body) as { event: HermesPlatformEvent };
          payload.event.quote = quote;
          body = JSON.stringify(payload);
        }
        const timestamp = Math.floor(Date.now() / 1000);
        const signature = signWebhookPayload(body, loaded.bot.webhookSecret, timestamp);
        const response = await fetch(loaded.bot.webhookUrl, {
          method: "POST",
          signal: options.signal,
          headers: {
            "Content-Type": "application/json",
            "X-Webhook-Timestamp": String(timestamp),
            "X-Webhook-Signature": signature,
            "X-TheChat-Bot-Id": loaded.bot.id,
            "X-TheChat-Invocation-Id": invocationId,
          },
          body,
        });
        span.setAttribute("http.response.status_code", response.status);
        if (!response.ok) {
          const error = new Error(`Hermes webhook failed with HTTP ${response.status}`);
          span.recordException(error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
          span.setAttribute("thechat.hermes_platform.delivery_status", "failed");
          throw error;
        }
        const claimedAt = new Date();
        // A fast webhook consumer may post execution progress/completion before
        // the delivery request returns. Only close the transient delivery state
        // if it is still `running`; never overwrite post-claim metadata.
        await db
          .update(botInvocations)
          .set({
            status: "claimed",
            completedAt: claimedAt,
            updatedAt: claimedAt,
          })
          .where(
            and(
              eq(botInvocations.id, invocationId),
              eq(botInvocations.status, "running"),
            ),
          );
        await publishInvocationUpdate(invocationId);
        span.setAttribute("thechat.hermes_platform.delivery_status", "delivered");
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        span.recordException(failure);
        span.setStatus({ code: SpanStatusCode.ERROR, message: failure.message });
        span.setAttribute("thechat.hermes_platform.delivery_status", "failed");
        if (options.failOnError) await failInvocation(invocationId, failure);
        throw failure;
      }
    },
  );
}

function getHermesPlatformDeliveryMode(requestJson: Record<string, unknown> | null): HermesPlatformDeliveryMode | null {
  const deliveryMode = requestJson?.deliveryMode;
  return deliveryMode === "polling" || deliveryMode === "webhook" ? deliveryMode : null;
}

function storedHermesWebhookBody(
  requestJson: Record<string, unknown> | null | undefined,
): string | null {
  const body = requestJson?.[HERMES_WEBHOOK_BODY_FIELD];
  return typeof body === "string" && body.length > 0 ? body : null;
}

function conversationChatId(conversation: { id: string }) {
  return conversation.id;
}

function conversationIdFromHermesChatId(chatId: string | null | undefined): string | null {
  if (!chatId) return null;
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (uuidPattern.test(chatId)) return chatId;
  const match = chatId.match(/(?:^|:)conversation:([^:]+)/);
  return match?.[1] ?? null;
}

async function resolveHermesPlatformMessageTarget(input: {
  authenticatedBotId: string;
  invocationId?: string | null;
  botId?: string;
  conversationId?: string;
  chatId?: string | null;
  threadId?: string | null;
}): Promise<HermesPlatformMessageTarget> {
  if (input.invocationId) {
    const loaded = await loadInvocationContext(input.invocationId);
    if (!loaded) throw new ServiceError("Invocation not found", 404);
    if (loaded.bot.kind !== "hermes") throw new ServiceError("Invocation is not for a Hermes bot", 400);
    if (loaded.bot.id !== input.authenticatedBotId) throw new ServiceError("Bot token does not match invocation", 403);
    if (input.botId && input.botId !== loaded.bot.id) throw new ServiceError("Bot does not match invocation", 400);
    if (input.conversationId && input.conversationId !== loaded.conversation.id) {
      throw new ServiceError("Conversation does not match invocation", 400);
    }
    const threadId = resolveInvocationThreadId(loaded);
    if (input.threadId && input.threadId !== threadId) {
      throw new ServiceError("Thread does not match invocation", 400);
    }
    return {
      invocation: loaded.invocation,
      bot: loaded.bot,
      botName: loaded.botName,
      conversation: loaded.conversation,
      threadId,
      parentMessageId: invocationReplyRoot(loaded),
    };
  }

  if (input.botId && input.botId !== input.authenticatedBotId) {
    throw new ServiceError("Bot token does not match bot", 403);
  }

  const [botRow] = await db
    .select({
      bot: bots,
      botName: users.name,
    })
    .from(bots)
    .innerJoin(users, eq(bots.userId, users.id))
    .where(eq(bots.id, input.authenticatedBotId))
    .limit(1);
  if (!botRow || botRow.bot.kind !== "hermes") throw new ServiceError("Bot token is not for a Hermes bot", 403);

  let conversationId = input.conversationId ?? conversationIdFromHermesChatId(input.chatId);
  if (!conversationId) throw new ServiceError("conversationId or resolvable chatId is required", 400);

  const [conversation] = await db
    .select()
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!conversation) throw new ServiceError("Conversation not found", 404);

  const [participant] = await db
    .select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(
      and(
        eq(conversationParticipants.conversationId, conversation.id),
        eq(conversationParticipants.userId, botRow.bot.userId),
      ),
    )
    .limit(1);
  if (!participant) throw new ServiceError("Bot is not a participant of this conversation", 403);
  const threadId = input.threadId ?? null;
  if (threadId) await requireConversationThread(conversation.id, threadId);

  return {
    invocation: null,
    bot: botRow.bot,
    botName: botRow.botName,
    conversation,
    threadId,
    parentMessageId: null,
  };
}

function resolveInvocationThreadId(
  loaded: NonNullable<Awaited<ReturnType<typeof loadInvocationContext>>>,
) {
  const requestJson = recordFromJson(loaded.invocation.requestJson);
  const requestThreadId =
    typeof requestJson.threadId === "string" && requestJson.threadId
      ? requestJson.threadId
      : null;
  return loaded.invocation.threadId ?? loaded.triggerMessage.threadId ?? requestThreadId ?? null;
}

export async function publishHermesPlatformMessage(input: {
  authenticatedBotId: string;
  invocationId?: string | null;
  /** Legacy text, or the request's canonical body (parts or content). */
  content: string | MessageBody;
  attachmentIds?: string[];
  platformMessageId?: string | null;
  botId?: string;
  conversationId?: string;
  chatId?: string | null;
  threadId?: string | null;
  complete?: boolean;
  /** A progress update ("⏳ Working"), not the run's answer. */
  interim?: boolean;
}) {
  return withSpan(
    "hermes_platform.message.record",
    {
      "messaging.system": "thechat",
      "messaging.operation": "hermes_message",
      "thechat.hermes_platform.message.has_invocation": Boolean(input.invocationId),
      "thechat.hermes_platform.message.complete": Boolean(input.invocationId && input.complete === true),
      "thechat.hermes_platform.message.interim": input.interim === true && input.complete !== true,
    },
    async (span) => {
      const body: MessageBody =
        typeof input.content === "string"
          ? { format: "legacy-text", content: input.content }
          : input.content;
      const attachmentIds = input.attachmentIds ?? [];
      if (!messageBodyHasText(body) && attachmentIds.length === 0) {
        throw new ServiceError(
          "Message text or at least one attachment is required",
          400,
        );
      }
      const attachmentConfig = loadAttachmentConfig();
      if (attachmentIds.length > attachmentConfig.maxPerMessage) {
        throw new ServiceError("Too many attachments", 400);
      }
      if (new Set(attachmentIds).size !== attachmentIds.length) {
        throw new ServiceError("attachmentIds must be unique", 400);
      }

      const target = await resolveHermesPlatformMessageTarget(input);
      await db.transaction((tx) =>
        requireConversationMutationAccess(
          tx,
          target.conversation.id,
          target.bot.userId,
        ),
      );
      if (attachmentIds.length > 0 && !target.bot.attachmentAccess) {
        throw new ServiceError(
          "Attachment access is not enabled for this bot",
          403,
        );
      }
      const shouldComplete = Boolean(target.invocation && input.complete === true);
      // A message that completes the run is its answer, whatever else it claims.
      const interim = input.interim === true && !shouldComplete;
      const previousResponseJson = recordFromJson(target.invocation?.responseJson);
      const shouldFinalize = shouldComplete &&
        !hasHermesExecutionCompletion(previousResponseJson);
      const previousPlatformMessageId = previousResponseJson.platformMessageId;
      if (target.invocation) {
        span.setAttribute("thechat.bot_invocation.status.previous", target.invocation.status);
      }
      span.setAttribute(
        "thechat.hermes_platform.message.has_previous_response",
        Boolean(target.invocation?.responseMessageId),
      );

      if (
        shouldComplete &&
        target.invocation &&
        target.invocation.responseMessageId &&
        input.platformMessageId &&
        previousPlatformMessageId === input.platformMessageId &&
        hasHermesExecutionCompletion(previousResponseJson)
      ) {
        const existing = await findIdempotentMessage(
          db,
          target.bot.userId,
          input.platformMessageId,
        );
        if (
          !existing ||
          existing.id !== target.invocation.responseMessageId
        ) {
          throw new ServiceError("Idempotent Hermes response was not found", 409);
        }
        await assertIdempotentCommandMatches(db, existing, {
          conversationId: target.conversation.id,
          threadId: target.threadId,
          body,
          attachmentIds,
        });
        span.setAttribute("thechat.hermes_platform.message.duplicate", true);
        await finishHermesProgress(target.invocation.id, "invocation.completed", {
          reason: "duplicate message completion",
        });
        return {
          messageId: target.invocation.responseMessageId,
          threadId: target.threadId,
          duplicate: true,
        };
      }

      const now = new Date();
      const clientMessageId = input.platformMessageId ?? crypto.randomUUID();
      const transactionResult = await db.transaction(async (tx) => {
        await requireConversationMutationAccess(
          tx,
          target.conversation.id,
          target.bot.userId,
        );
        // A bot's references are validated like a person's: participants
        // of this conversation only, resolved in this transaction.
        const canonical = await canonicalizeMessageBody(tx, target.conversation.id, body);
        const content = canonical.content;
        const [inserted] = await tx
          .insert(messages)
          .values({
            conversationId: target.conversation.id,
            threadId: target.threadId,
            parentMessageId: target.parentMessageId,
            senderId: target.bot.userId,
            clientMessageId,
            content,
            contentFormat: canonical.contentFormat,
            parts:
              canonical.parts ??
              (content ? [{ type: "text", text: content }] : null),
            interim,
          })
          .onConflictDoNothing({
            target: [messages.senderId, messages.clientMessageId],
          })
          .returning();

        if (!inserted) {
          const existing = await findIdempotentMessage(
            tx,
            target.bot.userId,
            clientMessageId,
          );
          if (!existing) {
            throw new Error("Failed to resolve idempotent Hermes message");
          }
          await assertIdempotentCommandMatches(tx, existing, {
            conversationId: target.conversation.id,
            threadId: target.threadId,
            body,
            attachmentIds,
          });
          return { message: existing, duplicate: true };
        }

        await rejectRetiredSendKey(tx, target.bot.userId, clientMessageId);

        // A progress update is not something to catch up on: the answer that
        // follows is. Only the answer marks the conversation (or thread) unread.
        if (!inserted.interim) {
          await recordThreadReply(tx, inserted);
          await recordReplyAwareUnreads(tx, inserted);
        }

        await attachReadyAttachments(tx, {
          messageId: inserted.id,
          attachmentIds,
          conversationId: target.conversation.id,
          uploaderId: target.bot.userId,
        });

        if (target.invocation && interim) {
          // Progress keeps the run alive but is never recorded as its output.
          await tx
            .update(botInvocations)
            .set({ updatedAt: now })
            .where(eq(botInvocations.id, target.invocation.id));
        } else if (target.invocation) {
          await tx
            .update(botInvocations)
            .set({
              ...(shouldFinalize
                ? {
                    status: "claimed",
                    completedAt: target.invocation.completedAt ?? now,
                    error: null,
                  }
                : {}),
              responseMessageId: inserted.id,
              responseJson: {
                ...previousResponseJson,
                platform: "thechat",
                platformMessageId: input.platformMessageId ?? null,
                output: content,
                ...(shouldFinalize
                  ? {
                      completion: {
                        type: "message",
                        platformMessageId: input.platformMessageId ?? null,
                      },
                    }
                  : {}),
              },
              updatedAt: now,
            })
            .where(eq(botInvocations.id, target.invocation.id));
        }
        if (target.threadId) {
          await tx
            .update(conversationThreads)
            .set({
              lastActivityAt: inserted.createdAt,
              updatedAt: inserted.createdAt,
            })
            .where(eq(conversationThreads.id, target.threadId));
        }

        const automation = nextAutomationContext(
          target.invocation,
          target.invocation?.triggerMessageId ?? inserted.id,
        );
        const targetBotIds = await resolveMessageBotTargetIds(tx, {
          conversationId: inserted.conversationId,
          content: inserted.content,
          contentFormat: canonical.contentFormat,
          referencedUserIds: canonical.references.map((reference) => reference.userId),
          senderId: inserted.senderId,
          senderType: "bot",
        });
        const event = createChatMessageSentV1({
          messageId: inserted.id,
          conversationId: inserted.conversationId,
          targetBotIds,
          messageKind: "bot_response",
          automationDepth: automation.automationDepth,
          senderId: inserted.senderId,
          senderType: "bot",
          workspaceId: target.conversation.workspaceId,
          correlationId: automation.correlationId,
          causationId: target.invocation?.id,
          occurredAt: inserted.createdAt,
        });
        await enqueueDomainEvent(tx, event, {
          partitionKey: inserted.conversationId,
        });
        return { message: inserted, duplicate: false };
      });

      const responseMessage = transactionResult.message;
      if (transactionResult.duplicate) {
        span.setAttribute("thechat.hermes_platform.message.duplicate", true);
        return {
          messageId: responseMessage.id,
          threadId: responseMessage.threadId,
          duplicate: true,
        };
      }

      if (target.invocation) {
        span.setAttribute(
          "thechat.bot_invocation.status.next",
          shouldComplete ? "claimed" : target.invocation.status,
        );
      }
      await publishBotMessage(responseMessage, target.botName, target.conversation.type);
      if (target.invocation) await publishInvocationUpdate(target.invocation.id);
      if (target.invocation && shouldFinalize) {
        await finishHermesProgress(target.invocation.id, "invocation.completed", {
          platformMessageId: input.platformMessageId ?? null,
        });
      }
      return { messageId: responseMessage.id, threadId: responseMessage.threadId, duplicate: false };
    },
  );
}

export async function completeHermesPlatformInvocationSilently(input: {
  authenticatedBotId: string;
  invocationId: string;
  reason?: string | null;
}) {
  return withSpan(
    "hermes_platform.invocation.complete",
    {
      "messaging.system": "thechat",
      "messaging.operation": "hermes_complete",
    },
    async (span) => {
      const loaded = await loadInvocationContext(input.invocationId);
      if (!loaded) throw new ServiceError("Invocation not found", 404);
      if (loaded.bot.kind !== "hermes") throw new ServiceError("Invocation is not for a Hermes bot", 400);
      if (loaded.bot.id !== input.authenticatedBotId) throw new ServiceError("Bot token does not match invocation", 403);
      await requireCurrentBotConversationAccess(
        loaded.conversation.id,
        loaded.bot.userId,
      );

      span.setAttribute("thechat.bot_invocation.status.previous", loaded.invocation.status);
      const previousResponseJson = recordFromJson(loaded.invocation.responseJson);
      if (
        loaded.invocation.status === "completed" ||
        loaded.invocation.status === "failed" ||
        loaded.invocation.status === "cancelled" ||
        hasHermesExecutionCompletion(previousResponseJson)
      ) {
        span.setAttribute("thechat.hermes_platform.complete.duplicate", true);
        await finishHermesProgress(
          input.invocationId,
          terminalProgressTypeForInvocation(
            loaded.invocation.status as BotInvocationStatus,
            previousResponseJson,
          ),
          { reason: input.reason ?? null },
        );
        return { ok: true, duplicate: true };
      }

      const hasPriorResponse = Object.keys(previousResponseJson).length > 0;
      const completedAt = new Date();
      const completed = await db.transaction(async (tx) => {
        await requireConversationMutationAccess(
          tx,
          loaded.conversation.id,
          loaded.bot.userId,
        );
        const [updated] = await tx
          .update(botInvocations)
          .set({
            status: "claimed",
            responseJson: hasPriorResponse
              ? {
                  ...previousResponseJson,
                  completion: {
                    type: "silent",
                    reason: input.reason ?? null,
                  },
                }
              : {
                  platform: "thechat",
                  output: null,
                  silent: true,
                  reason: input.reason ?? null,
                  completion: {
                    type: "silent",
                    reason: input.reason ?? null,
                  },
                },
            error: null,
            completedAt: loaded.invocation.completedAt ?? completedAt,
            updatedAt: completedAt,
          })
          .where(
            and(
              eq(botInvocations.id, input.invocationId),
              notInArray(botInvocations.status, [
                "completed",
                "failed",
                "cancelled",
              ]),
            ),
          )
          .returning({ id: botInvocations.id });
        return updated ?? null;
      });
      if (!completed) {
        return { ok: true, duplicate: true };
      }

      await publishInvocationUpdate(input.invocationId);
      await finishHermesProgress(input.invocationId, "invocation.completed", {
        reason: input.reason ?? null,
      });
      return { ok: true, duplicate: false };
    },
  );
}

export async function failHermesPlatformInvocation(input: {
  authenticatedBotId: string;
  invocationId: string;
  error: string;
}) {
  const loaded = await loadInvocationContext(input.invocationId);
  if (!loaded) throw new ServiceError("Invocation not found", 404);
  if (loaded.bot.kind !== "hermes") throw new ServiceError("Invocation is not for a Hermes bot", 400);
  if (loaded.bot.id !== input.authenticatedBotId) throw new ServiceError("Bot token does not match invocation", 403);
  await requireCurrentBotConversationAccess(
    loaded.conversation.id,
    loaded.bot.userId,
  );
  return recordHermesExecutionFailure(loaded, input.error);
}

export async function cancelHermesPlatformInvocation(input: {
  authenticatedBotId: string;
  invocationId: string;
  reason?: string | null;
}) {
  const loaded = await loadInvocationContext(input.invocationId);
  if (!loaded) throw new ServiceError("Invocation not found", 404);
  if (loaded.bot.kind !== "hermes") throw new ServiceError("Invocation is not for a Hermes bot", 400);
  if (loaded.bot.id !== input.authenticatedBotId) throw new ServiceError("Bot token does not match invocation", 403);
  await requireCurrentBotConversationAccess(
    loaded.conversation.id,
    loaded.bot.userId,
  );

  const previousResponseJson = recordFromJson(loaded.invocation.responseJson);
  if (
    loaded.invocation.status === "completed" ||
    loaded.invocation.status === "failed" ||
    loaded.invocation.status === "cancelled" ||
    hasHermesExecutionCompletion(previousResponseJson)
  ) {
    await finishHermesProgress(
      input.invocationId,
      terminalProgressTypeForInvocation(
        loaded.invocation.status as BotInvocationStatus,
        previousResponseJson,
      ),
      { reason: input.reason ?? null },
    );
    return { ok: true, duplicate: true };
  }

  const reason = input.reason?.trim() || "Hermes gateway cancelled the message";
  const cancelledAt = new Date();
  const cancelled = await db.transaction(async (tx) => {
    await requireConversationMutationAccess(
      tx,
      loaded.conversation.id,
      loaded.bot.userId,
    );
    const [updated] = await tx
      .update(botInvocations)
      .set({
        status: "claimed",
        responseJson: {
          ...previousResponseJson,
          platform: "thechat",
          cancelled: true,
          reason,
          completion: { type: "cancelled", reason },
        },
        error: reason,
        completedAt: loaded.invocation.completedAt ?? cancelledAt,
        updatedAt: cancelledAt,
      })
      .where(
        and(
          eq(botInvocations.id, input.invocationId),
          notInArray(botInvocations.status, ["completed", "failed", "cancelled"]),
        ),
      )
      .returning({ id: botInvocations.id });
    return updated ?? null;
  });
  if (!cancelled) {
    return { ok: true, duplicate: true };
  }

  await publishInvocationUpdate(input.invocationId);
  await finishHermesProgress(input.invocationId, "invocation.cancelled", { reason });
  return { ok: true, duplicate: false };
}

async function recordHermesExecutionFailure(
  loaded: NonNullable<Awaited<ReturnType<typeof loadInvocationContext>>>,
  error: string,
) {
  const previousResponseJson = recordFromJson(loaded.invocation.responseJson);
  if (
    loaded.invocation.status === "completed" ||
    loaded.invocation.status === "failed" ||
    loaded.invocation.status === "cancelled" ||
    hasHermesExecutionCompletion(previousResponseJson)
  ) {
    await finishHermesProgress(
      loaded.invocation.id,
      terminalProgressTypeForInvocation(
        loaded.invocation.status as BotInvocationStatus,
        previousResponseJson,
      ),
      { error },
    );
    return { ok: true, duplicate: true };
  }

  const failedAt = new Date();
  const content = `Hermes run failed: ${error}`;
  const responseMessage = await db.transaction(async (tx) => {
    await requireConversationMutationAccess(
      tx,
      loaded.conversation.id,
      loaded.bot.userId,
    );
    const [inserted] = await tx
      .insert(messages)
      .values({
        conversationId: loaded.conversation.id,
        threadId: resolveInvocationThreadId(loaded),
        parentMessageId: invocationReplyRoot(loaded),
        senderId: loaded.bot.userId,
        content,
        parts: [{ type: "text", text: content }],
      })
      .returning();

    await recordThreadReply(tx, inserted);
    await recordReplyAwareUnreads(tx, inserted);

    await tx
      .update(botInvocations)
      .set({
        status: "claimed",
        responseMessageId: inserted.id,
        responseJson: {
          ...previousResponseJson,
          platform: "thechat",
          completion: { type: "failed", error },
        },
        error,
        completedAt: loaded.invocation.completedAt ?? failedAt,
        updatedAt: failedAt,
      })
      .where(eq(botInvocations.id, loaded.invocation.id));

    const automation = nextAutomationContext(
      loaded.invocation,
      loaded.triggerMessage.id,
    );
    const event = createChatMessageSentV1({
      messageId: inserted.id,
      conversationId: inserted.conversationId,
      targetBotIds: [],
      messageKind: "system_failure",
      automationDepth: automation.automationDepth,
      senderId: inserted.senderId,
      senderType: "bot",
      workspaceId: loaded.conversation.workspaceId,
      correlationId: automation.correlationId,
      causationId: loaded.invocation.id,
      occurredAt: inserted.createdAt,
    });
    await enqueueDomainEvent(tx, event, {
      partitionKey: inserted.conversationId,
    });
    return inserted;
  });

  await publishBotMessage(responseMessage, loaded.botName, loaded.conversation.type);
  await publishInvocationUpdate(loaded.invocation.id);
  await finishHermesProgress(loaded.invocation.id, "invocation.failed", { error });
  return { ok: true, duplicate: false };
}

type HermesTerminalProgressType =
  | "invocation.completed"
  | "invocation.failed"
  | "invocation.cancelled";

async function finishHermesProgress(
  invocationId: string,
  type: HermesTerminalProgressType,
  payload: Record<string, unknown>,
) {
  const loaded = await loadInvocationContext(invocationId);
  if (!loaded || loaded.bot.kind !== "hermes") return;

  try {
    // Lazy import: bot-requests reaches bot-runtime through conversations.
    const { cancelOpenBotRequestsForInvocation } = await import("./bot-requests");
    await cancelOpenBotRequestsForInvocation(
      loaded.invocation.id,
      type === "invocation.completed"
        ? "Hermes finished the run before this was answered."
        : "The Hermes run ended before this was answered.",
    );
  } catch (error) {
    botRuntimeLog.warn({ err: error, invocationId }, "Failed to close open bot requests");
  }

  const store = getBotProgressStore();
  const status = type.slice("invocation.".length);
  try {
    const event = await store.append({
      invocationId: loaded.invocation.id,
      botId: loaded.bot.id,
      conversationId: loaded.conversation.id,
      threadId: resolveInvocationThreadId(loaded),
      type,
      status,
      toolCallId: null,
      toolName: null,
      label: null,
      preview: null,
      payload,
      occurredAt: new Date(),
    });
    const participantRows = await db
      .select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .where(eq(conversationParticipants.conversationId, loaded.conversation.id));
    await publishWsEventToUsers(participantRows.map((p) => p.userId), {
      type: "bot_invocation_progress",
      conversationId: loaded.conversation.id,
      invocationId: loaded.invocation.id,
      event,
      invocation: toPublicInvocationFromContext(loaded),
    });
  } finally {
    await store.clear({
      invocationId: loaded.invocation.id,
      conversationId: loaded.conversation.id,
    });
  }
}

export async function publishHermesPlatformTyping(input: {
  authenticatedBotId: string;
  invocationId: string;
  botId?: string;
  conversationId?: string;
  threadId?: string | null;
}) {
  const loaded = await loadInvocationContext(input.invocationId);
  if (!loaded) throw new ServiceError("Invocation not found", 404);
  if (loaded.bot.kind !== "hermes") throw new ServiceError("Invocation is not for a Hermes bot", 400);
  if (loaded.bot.id !== input.authenticatedBotId) throw new ServiceError("Bot token does not match invocation", 403);
  if (input.botId && input.botId !== loaded.bot.id) throw new ServiceError("Bot does not match invocation", 400);
  if (input.conversationId && input.conversationId !== loaded.conversation.id) {
    throw new ServiceError("Conversation does not match invocation", 400);
  }
  await requireCurrentBotConversationAccess(
    loaded.conversation.id,
    loaded.bot.userId,
  );
  const threadId = resolveInvocationThreadId(loaded);
  if (input.threadId && input.threadId !== threadId) {
    throw new ServiceError("Thread does not match invocation", 400);
  }

  await getBotProgressStore().touch({
    invocationId: loaded.invocation.id,
    conversationId: loaded.conversation.id,
  });

  const participantRows = await db
    .select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(eq(conversationParticipants.conversationId, loaded.conversation.id));
  await publishWsEventToUsers(participantRows.map((p) => p.userId), {
    type: "typing",
    conversationId: loaded.conversation.id,
    threadId,
    userId: loaded.bot.userId,
    userName: loaded.botName,
  });
  return { ok: true };
}

export async function publishHermesPlatformProgress(
  input: HermesPlatformProgressInput,
): Promise<{ ok: true; event: BotInvocationProgressEventPublic | null }> {
  return withSpan(
    "hermes_platform.progress.record",
    {
      "messaging.system": "thechat",
      "messaging.operation": "hermes_progress",
      "thechat.hermes_progress.type": input.type,
      "thechat.hermes_progress.tool": input.type.startsWith("secure.input.") ? "" : input.toolName ?? "",
    },
    async (span) => {
      const loaded = await loadInvocationContext(input.invocationId);
      if (!loaded) throw new ServiceError("Invocation not found", 404);
      if (loaded.bot.kind !== "hermes") throw new ServiceError("Invocation is not for a Hermes bot", 400);
      if (loaded.bot.id !== input.authenticatedBotId) throw new ServiceError("Bot token does not match invocation", 403);
      if (input.botId && input.botId !== loaded.bot.id) throw new ServiceError("Bot does not match invocation", 400);
      if (input.conversationId && input.conversationId !== loaded.conversation.id) {
        throw new ServiceError("Conversation does not match invocation", 400);
      }
      await requireCurrentBotConversationAccess(
        loaded.conversation.id,
        loaded.bot.userId,
      );
      const responseJson = recordFromJson(loaded.invocation.responseJson);
      const generatedTitle = titleFromProgressInput(input);
      const executionAlreadyTerminal =
        loaded.invocation.status === "completed" ||
        loaded.invocation.status === "failed" ||
        loaded.invocation.status === "cancelled" ||
        hasHermesExecutionCompletion(responseJson);
      if (executionAlreadyTerminal) {
        if (input.type === "session.title") {
          await updateHermesThreadTitleFromProgress(loaded, generatedTitle);
          return { ok: true, event: null };
        }
        throw new ServiceError("Invocation execution is already terminal", 409);
      }
      if (input.type === "session.title") {
        await updateHermesThreadTitleFromProgress(loaded, generatedTitle);
      }

      if (input.type.startsWith("secure.input.")) {
        if (!["running", "claimed"].includes(loaded.invocation.status)) throw secureInputError(409);
        const store = getBotProgressStore();
        if (input.type === "secure.input.request") {
          const parsed = secureInputRequestSchema.safeParse(input.payload);
          if (!parsed.success) throw new ServiceError("Invalid secure input request", 400);
          const request = parsed.data;
          if (request.requesterUserId !== loaded.triggerMessage.senderId || loaded.triggerSender.type !== "human") throw secureInputError(403);
          if (secureInputNeedsBotOwner(request.promptKind) && loaded.bot.ownerId !== request.requesterUserId) throw secureInputError(403);
          await requireSecureInputHumanAccess(loaded.conversation.id, request.requesterUserId);
          if (!loaded.bot.webhookUrl || request.expiresAt <= Date.now() || maskedPromptExpiryTooFar(request.expiresAt, Date.now())) throw secureInputError(400);
          const previous = await store.findRequest?.(loaded.invocation.id, "secure.input.request", request.requestId);
          const original = previous ? secureInputRequestSchema.safeParse(previous.payload) : null;
          if (original && (!original.success || JSON.stringify(original.data) !== JSON.stringify(request))) throw secureInputError(409);
          const presentation = SECURE_INPUT_KINDS[request.promptKind];
          input = { ...input, status: "waiting", toolCallId: null, toolName: null, label: presentation.title, preview: presentation.description, payload: request };
        } else if (input.type === "secure.input.resolved") {
          const parsed = secureInputResolvedSchema.safeParse(input.payload);
          if (!parsed.success) throw new ServiceError("Invalid secure input resolution", 400);
          const event = await store.findRequest?.(loaded.invocation.id, "secure.input.request", parsed.data.requestId);
          const original = secureInputRequestSchema.safeParse(event?.payload);
          if (!event || event.botId !== loaded.bot.id || event.conversationId !== loaded.conversation.id || !original.success || original.data.sessionKey !== parsed.data.sessionKey) throw secureInputError(409);
          if (loaded.triggerSender.type !== "human" || original.data.requesterUserId !== loaded.triggerMessage.senderId) throw secureInputError(403);
          if (secureInputNeedsBotOwner(original.data.promptKind) && loaded.bot.ownerId !== original.data.requesterUserId) throw secureInputError(403);
          await requireSecureInputHumanAccess(loaded.conversation.id, original.data.requesterUserId);
          input = { ...input, status: "completed", toolCallId: null, toolName: null, label: "Secure input response", preview: null, payload: parsed.data };
        } else throw new ServiceError("Invalid secure input progress", 400);
      }
      if (input.type.startsWith("vault.unlock.")) {
        const events = await getBotProgressStore().listForConversation(loaded.conversation.id, [loaded.invocation.id]);
        if (input.type === "vault.unlock.request") {
          const parsed = vaultUnlockRequestSchema.safeParse(input.payload);
          if (!parsed.success) throw new ServiceError("Invalid vault unlock request", 400);
          const request = parsed.data;
          validateVaultPublicKey(request.publicKeySpkiB64);
          if (request.requesterUserId !== loaded.triggerMessage.senderId || loaded.triggerSender.type !== "human") {
            throw new ServiceError("Vault unlock requires the original human requester", 403);
          }
          await requireConversationParticipant(loaded.conversation.id, request.requesterUserId);
          if (request.expiresAt <= Date.now() || maskedPromptExpiryTooFar(request.expiresAt, Date.now())) throw new ServiceError("Invalid vault unlock expiry",400);
          const previous = events.find(e => e.invocationId === loaded.invocation.id && e.type === input.type && e.payload?.requestId === request.requestId)
            ?? await getBotProgressStore().findRequest?.(loaded.invocation.id,"vault.unlock.request",request.requestId);
          // Redis's Lua JSON encoder may reorder keys; compare schema-canonical
          // metadata without changing any authenticated context value.
          const original = previous ? vaultUnlockRequestSchema.safeParse(previous.payload) : null;
          if (original && (!original.success || JSON.stringify(original.data) !== JSON.stringify(request))) throw new ServiceError("Vault unlock request changed",409);
          input = {...input, status:"waiting",toolCallId:null,toolName:null,label:"Unlock Bitwarden",preview:VAULT_UNLOCK_PREVIEW,payload:request};
        } else if (input.type === "vault.unlock.resolved") {
          const parsed = vaultUnlockResolvedSchema.safeParse(input.payload);
          if (!parsed.success) throw new ServiceError("Invalid vault unlock resolution",400);
          const request = events.find(e => e.invocationId === loaded.invocation.id && e.type === "vault.unlock.request" && e.payload?.requestId === parsed.data.requestId && e.payload?.sessionKey === parsed.data.sessionKey)
            ?? await getBotProgressStore().findRequest?.(loaded.invocation.id,"vault.unlock.request",parsed.data.requestId);
          if (!request || request.botId !== loaded.bot.id || request.conversationId !== loaded.conversation.id || request.payload?.sessionKey !== parsed.data.sessionKey) throw new ServiceError("Vault unlock request not found",409);
          input = {...input,status:"completed",toolCallId:null,toolName:null,label:"Bitwarden unlock response",preview:null,payload:parsed.data};
        } else { throw new ServiceError("Invalid vault unlock progress",400); }
      }

      const participantRows = await db
        .select({ userId: conversationParticipants.userId })
        .from(conversationParticipants)
        .where(eq(conversationParticipants.conversationId, loaded.conversation.id));

      const progressStore = getBotProgressStore();
      const event = await progressStore.append({
        invocationId: loaded.invocation.id,
        botId: loaded.bot.id,
        conversationId: loaded.conversation.id,
        threadId: resolveInvocationThreadId(loaded),
        type: input.type,
        status: input.status ?? null,
        toolCallId: input.toolCallId ?? null,
        toolName: input.toolName ?? null,
        label: input.label ?? null,
        preview: input.preview ?? null,
        payload: input.payload ?? null,
        occurredAt: input.occurredAt ?? new Date(),
      });
      // The store atomically chooses the first request even if concurrent
      // preflight reads both saw no request. Reject the losing altered replay.
      if (input.type === "vault.unlock.request" || input.type === "secure.input.request") {
        const canonical = (input.type === "secure.input.request" ? secureInputRequestSchema : vaultUnlockRequestSchema).safeParse(event.payload);
        if (!canonical.success || JSON.stringify(canonical.data) !== JSON.stringify(input.payload)) {
          throw new ServiceError("Vault unlock request changed", 409);
        }
      }
      // Re-check after the transient write so a completion that won the race
      // cannot be followed by a resurrecting progress event.
      const latestInvocation = await db.query.botInvocations.findFirst({
        where: eq(botInvocations.id, loaded.invocation.id),
        columns: {
          status: true,
          responseJson: true,
        },
      });
      const latestResponseJson = recordFromJson(latestInvocation?.responseJson);
      if (
        !latestInvocation ||
        latestInvocation.status === "completed" ||
        latestInvocation.status === "failed" ||
        latestInvocation.status === "cancelled" ||
        hasHermesExecutionCompletion(latestResponseJson)
      ) {
        await progressStore.clear({
          invocationId: loaded.invocation.id,
          conversationId: loaded.conversation.id,
        });
        if (input.type === "session.title") return { ok: true, event: null };
        throw new ServiceError("Invocation execution is already terminal", 409);
      }
      span.setAttribute("thechat.hermes_progress.sequence", event.sequence);
      const participantUserIds = participantRows.map((participant) => participant.userId)
        .filter(id => !(input.type.startsWith("vault.unlock.") || input.type.startsWith("secure.input.")) || id === loaded.triggerMessage.senderId);
      const progressInvocation = toProgressCompatibleInvocation(
        toPublicInvocationFromContext(loaded),
      );
      await publishWsEventToUsers(participantUserIds, {
        type: "bot_invocation_updated",
        conversationId: loaded.conversation.id,
        invocation: progressInvocation,
      });
      await publishWsEventToUsers(participantUserIds, {
        type: "bot_invocation_progress",
        conversationId: loaded.conversation.id,
        invocationId: loaded.invocation.id,
        event,
        invocation: progressInvocation,
      });
      return { ok: true, event };
    },
  );
}

async function updateHermesThreadTitleFromProgress(
  loaded: NonNullable<Awaited<ReturnType<typeof loadInvocationContext>>>,
  title: string | null,
) {
  const threadId = resolveInvocationThreadId(loaded);
  if (!threadId || !title) return null;

  const now = new Date();
  const thread = await db.transaction(async (tx) => {
    await requireConversationMutationAccess(
      tx,
      loaded.conversation.id,
      loaded.bot.userId,
    );
    const latestInvocationId = tx
      .select({ id: botInvocations.id })
      .from(botInvocations)
      .where(
        and(
          eq(botInvocations.botId, loaded.bot.id),
          eq(botInvocations.conversationId, loaded.conversation.id),
          eq(botInvocations.threadId, threadId),
        ),
      )
      .orderBy(desc(botInvocations.createdAt), desc(botInvocations.id))
      .limit(1);
    const [updated] = await tx
      .update(conversationThreads)
      .set({
        title,
        updatedAt: now,
      })
      .where(
        and(
          eq(conversationThreads.id, threadId),
          eq(conversationThreads.conversationId, loaded.conversation.id),
          sql`${loaded.invocation.id} = (${latestInvocationId})`,
        ),
      )
      .returning();
    return updated ?? null;
  });
  if (!thread) return null;

  await publishConversationThreadUpdate(loaded.conversation.id, thread);
  return thread;
}

async function publishConversationThreadUpdate(
  conversationId: string,
  thread: typeof conversationThreads.$inferSelect,
) {
  const participantRows = await db
    .select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(eq(conversationParticipants.conversationId, conversationId));
  const event: WsServerEvent = {
    type: "conversation_thread_updated",
    conversationId,
    thread: toPublicConversationThread(thread),
  };
  await publishWsEventToUsers(participantRows.map((p) => p.userId), event);
}

async function failInvocation(
  invocationId: string,
  error: any,
  options: { onlyQueuedHermes?: boolean } = {},
) {
  const message = error?.message ?? String(error);
  const loaded = await loadInvocationContext(invocationId);
  const failedAt = new Date();
  const where = options.onlyQueuedHermes
    ? and(
        eq(botInvocations.id, invocationId),
        eq(botInvocations.adapterKind, "hermes"),
        eq(botInvocations.status, "queued"),
      )
    : and(
        eq(botInvocations.id, invocationId),
        notInArray(botInvocations.status, ["completed", "failed", "cancelled"]),
      );
  const result = await db.transaction(async (tx) => {
    if (loaded) {
      try {
        await requireConversationMutationAccess(
          tx,
          loaded.conversation.id,
          loaded.bot.userId,
        );
      } catch (accessError) {
        if (accessError instanceof ServiceError && accessError.status === 403) {
          return { failed: false as const, responseMessage: null };
        }
        throw accessError;
      }
    }
    const [failed] = await tx
      .update(botInvocations)
      .set({
        status: "failed",
        error: message,
        completedAt: failedAt,
        updatedAt: failedAt,
      })
      .where(where)
      .returning({ id: botInvocations.id });
    if (!failed) return { failed: false as const, responseMessage: null };

    if (loaded?.bot.kind !== "hermes") {
      return { failed: true as const, responseMessage: null };
    }

    const content = `Hermes run failed: ${message}`;
    const [responseMessage] = await tx
      .insert(messages)
      .values({
        conversationId: loaded.conversation.id,
        threadId: resolveInvocationThreadId(loaded),
        parentMessageId: invocationReplyRoot(loaded),
        senderId: loaded.bot.userId,
        content,
        parts: [{ type: "text", text: content }],
      })
      .returning();
    await recordThreadReply(tx, responseMessage);
    await recordReplyAwareUnreads(tx, responseMessage);
    await tx
      .update(botInvocations)
      .set({ responseMessageId: responseMessage.id })
      .where(eq(botInvocations.id, invocationId));

    const automation = nextAutomationContext(
      loaded.invocation,
      loaded.triggerMessage.id,
    );
    const event = createChatMessageSentV1({
      messageId: responseMessage.id,
      conversationId: responseMessage.conversationId,
      targetBotIds: [],
      messageKind: "system_failure",
      automationDepth: automation.automationDepth,
      senderId: responseMessage.senderId,
      senderType: "bot",
      workspaceId: loaded.conversation.workspaceId,
      correlationId: automation.correlationId,
      causationId: invocationId,
      occurredAt: responseMessage.createdAt,
    });
    await enqueueDomainEvent(tx, event, {
      partitionKey: responseMessage.conversationId,
    });
    return { failed: true as const, responseMessage };
  });
  if (!result.failed) return false;

  if (result.responseMessage && loaded) {
    await publishBotMessage(
      result.responseMessage,
      loaded.botName,
      loaded.conversation.type,
    );
  }

  await publishInvocationUpdate(invocationId);
  return true;
}

export const __botRuntimeInternalsForTests = {
  failQueuedHermesDispatch(invocationId: string, error: Error) {
    return failInvocation(invocationId, error, { onlyQueuedHermes: true });
  },
};

async function loadInvocationContext(invocationId: string) {
  const [row] = await db
    .select({
      invocation: botInvocations,
      bot: bots,
      botName: users.name,
      triggerMessage: messages,
      triggerSenderName: users.name,
      conversation: conversations,
    })
    .from(botInvocations)
    .innerJoin(bots, eq(botInvocations.botId, bots.id))
    .innerJoin(users, eq(bots.userId, users.id))
    .innerJoin(messages, eq(botInvocations.triggerMessageId, messages.id))
    .innerJoin(conversations, eq(botInvocations.conversationId, conversations.id))
    .where(eq(botInvocations.id, invocationId))
    .limit(1);

  if (!row) return null;

  const [triggerSender] = await db
    .select({ name: users.name, type: users.type })
    .from(users)
    .where(eq(users.id, row.triggerMessage.senderId))
    .limit(1);
  const [thread] = row.invocation.threadId
    ? await db
        .select()
        .from(conversationThreads)
        .where(eq(conversationThreads.id, row.invocation.threadId))
        .limit(1)
    : [null];

  return {
    invocation: row.invocation,
    bot: row.bot,
    botName: row.botName,
    triggerMessage: row.triggerMessage,
    triggerSender: { name: triggerSender?.name ?? "Unknown", type: triggerSender?.type },
    conversation: row.conversation,
    thread,
  };
}

async function markInvocationStatus(
  invocationId: string,
  status: BotInvocationStatus,
  fields: Partial<typeof botInvocations.$inferInsert> = {},
) {
  const [updated] = await db
    .update(botInvocations)
    .set({ ...fields, status, updatedAt: new Date() })
    .where(
      and(
        eq(botInvocations.id, invocationId),
        notInArray(botInvocations.status, ["completed", "failed", "cancelled"]),
      ),
    )
    .returning({ id: botInvocations.id });
  return Boolean(updated);
}

async function publishInvocationUpdate(invocationId: string) {
  const [invocationRow] = await db
    .select({
      id: botInvocations.id,
      botId: botInvocations.botId,
      botUserId: bots.userId,
      botName: users.name,
      botKind: bots.kind,
      conversationId: botInvocations.conversationId,
      threadId: botInvocations.threadId,
      triggerMessageId: botInvocations.triggerMessageId,
      responseMessageId: botInvocations.responseMessageId,
      adapterKind: botInvocations.adapterKind,
      status: botInvocations.status,
      externalRunId: botInvocations.externalRunId,
      requestJson: botInvocations.requestJson,
      responseJson: botInvocations.responseJson,
      error: botInvocations.error,
      startedAt: botInvocations.startedAt,
      completedAt: botInvocations.completedAt,
      createdAt: botInvocations.createdAt,
      updatedAt: botInvocations.updatedAt,
    })
    .from(botInvocations)
    .innerJoin(bots, eq(botInvocations.botId, bots.id))
    .innerJoin(users, eq(bots.userId, users.id))
    .where(eq(botInvocations.id, invocationId))
    .limit(1);
  if (!invocationRow) return;

  const participantRows = await db
    .select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(eq(conversationParticipants.conversationId, invocationRow.conversationId));

  const wsEvent: WsServerEvent = {
    type: "bot_invocation_updated",
    conversationId: invocationRow.conversationId,
    invocation: toPublicInvocation(invocationRow),
  };
  await publishWsEventToUsers(participantRows.map((p) => p.userId), wsEvent);
}

async function publishBotMessage(
  message: typeof messages.$inferSelect,
  senderName: string,
  conversationType: ConversationType,
) {
  const attachmentMetadata = await messageAttachmentsForBotDelivery(message.id);
  const participants = await db
    .select({
      userId: conversationParticipants.userId,
      userType: users.type,
      attachmentAccess: bots.attachmentAccess,
    })
    .from(conversationParticipants)
    .innerJoin(users, eq(users.id, conversationParticipants.userId))
    .leftJoin(bots, eq(bots.userId, users.id))
    .where(eq(conversationParticipants.conversationId, message.conversationId));
  const event: WsServerEvent = {
    type: "new_message",
    message: {
      id: message.id,
      conversationId: message.conversationId,
      threadId: message.threadId,
      senderId: message.senderId,
      senderName,
      senderType: "bot",
      content: message.content,
      ...(message.contentFormat === "parts-v1" ? { contentFormat: "parts-v1" as const } : {}),
      parts: message.parts ?? null,
      attachments: attachmentMetadata,
      ...(message.interim ? { interim: true as const } : {}),
      ...(message.parentMessageId ? { parentMessageId: message.parentMessageId } : {}),
      ...(message.parentMessageId && message.alsoSentToConversation
        ? { alsoSentToConversation: true as const }
        : {}),
      editedAt: message.editedAt?.toISOString() ?? null,
      createdAt: message.createdAt.toISOString(),
    } as ChatMessage,
    conversationType,
  };
  if (message.parentMessageId) {
    const rootThread = await threadSummaryForRoot(message.parentMessageId);
    if (rootThread && event.type === "new_message") event.rootThread = rootThread;
  }
  const scopedRecipients = participants
    .filter(
      (participant) =>
        participant.userType !== "bot" ||
        participant.attachmentAccess === true,
    )
    .map((participant) => participant.userId);
  const restrictedRecipients = participants
    .filter(
      (participant) =>
        participant.userType === "bot" &&
        participant.attachmentAccess !== true,
    )
    .map((participant) => participant.userId);
  await Promise.all([
    scopedRecipients.length > 0
      ? publishWsEventToUsers(scopedRecipients, event)
      : Promise.resolve(),
    restrictedRecipients.length > 0
      ? publishWsEventToUsers(restrictedRecipients, {
          ...event,
          message: { ...event.message, attachments: [] },
        })
      : Promise.resolve(),
  ]);
}

async function messageAttachmentsForBotDelivery(messageId: string) {
  const attachmentMap = await attachmentsByMessageIds([messageId]);
  return attachmentMap.get(messageId) ?? [];
}

async function requireSecureInputHumanAccess(conversationId: string, userId: string) {
  const access = await db.transaction(tx => requireConversationMutationAccess(tx, conversationId, userId));
  if (access.senderType !== "human") throw secureInputError(403);
}

async function requireCurrentBotConversationAccess(
  conversationId: string,
  botUserId: string,
) {
  return db.transaction((tx) =>
    requireConversationMutationAccess(tx, conversationId, botUserId),
  );
}

async function requireConversationParticipant(conversationId: string, userId: string) {
  const [participant] = await db
    .select({
      userId: conversationParticipants.userId,
      conversationType: conversations.type,
      workspaceMemberUserId: workspaceMembers.userId,
    })
    .from(conversationParticipants)
    .innerJoin(
      conversations,
      eq(conversationParticipants.conversationId, conversations.id),
    )
    .leftJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, conversations.workspaceId),
        eq(workspaceMembers.userId, userId),
      ),
    )
    .where(
      and(
        eq(conversationParticipants.conversationId, conversationId),
        eq(conversationParticipants.userId, userId),
      ),
    )
    .limit(1);
  if (
    !participant ||
    (participant.conversationType === "group" && !participant.workspaceMemberUserId)
  ) {
    throw new ServiceError("You are not a participant of this conversation", 403);
  }
}

async function requireConversationThread(conversationId: string, threadId: string) {
  const [thread] = await db
    .select({ id: conversationThreads.id })
    .from(conversationThreads)
    .where(
      and(
        eq(conversationThreads.id, threadId),
        eq(conversationThreads.conversationId, conversationId),
      ),
    )
    .limit(1);
  if (!thread) throw new ServiceError("Thread does not belong to this conversation", 400);
}

function getAsyncBus() {
  asyncBus ??= new PgBossAsyncBus();
  return asyncBus;
}

function toPublicInvocationFromContext(
  loaded: NonNullable<Awaited<ReturnType<typeof loadInvocationContext>>>,
) {
  return toPublicInvocation({
    id: loaded.invocation.id,
    botId: loaded.invocation.botId,
    botUserId: loaded.bot.userId,
    botName: loaded.botName,
    botKind: loaded.bot.kind,
    conversationId: loaded.invocation.conversationId,
    threadId: loaded.invocation.threadId,
    triggerMessageId: loaded.invocation.triggerMessageId,
    responseMessageId: loaded.invocation.responseMessageId,
    adapterKind: loaded.invocation.adapterKind,
    status: loaded.invocation.status,
    externalRunId: loaded.invocation.externalRunId,
    requestJson: loaded.invocation.requestJson,
    responseJson: loaded.invocation.responseJson,
    error: loaded.invocation.error,
    startedAt: loaded.invocation.startedAt,
    completedAt: loaded.invocation.completedAt,
    createdAt: loaded.invocation.createdAt,
    updatedAt: loaded.invocation.updatedAt,
  });
}

function toProgressCompatibleInvocation(
  invocation: BotInvocationPublic,
): BotInvocationPublic {
  return invocation.status === "claimed"
    ? { ...invocation, status: "running" }
    : invocation;
}

function toPublicInvocation(row: {
  id: string;
  botId: string;
  botUserId: string;
  botName: string;
  botKind: BotKind;
  conversationId: string;
  threadId: string | null;
  triggerMessageId: string;
  responseMessageId: string | null;
  adapterKind: string;
  status: string;
  externalRunId: string | null;
  requestJson: Record<string, unknown> | null;
  responseJson: Record<string, unknown> | null;
  error: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): BotInvocationPublic {
  return {
    id: row.id,
    botId: row.botId,
    botUserId: row.botUserId,
    botName: row.botName,
    botKind: row.botKind,
    conversationId: row.conversationId,
    threadId: row.threadId,
    triggerMessageId: row.triggerMessageId,
    responseMessageId: row.responseMessageId,
    adapterKind: row.adapterKind,
    status: row.status,
    externalRunId: row.externalRunId,
    requestJson: row.requestJson,
    responseJson: row.responseJson,
    error: row.error,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
