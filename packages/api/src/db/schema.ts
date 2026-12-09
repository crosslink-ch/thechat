import {
  pgTable,
  pgEnum,
  uuid,
  varchar,
  text,
  timestamp,
  jsonb,
  boolean,
  integer,
  bigint,
  primaryKey,
  index,
  uniqueIndex,
  foreignKey,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import type { BotCommandPublic, ChatMessagePart, MessageContentFormat, MessageForward } from "@thechat/shared";
import type { DomainEventEnvelope } from "../events/envelope";

// -- Enums --

export const userTypeEnum = pgEnum("user_type", ["human", "bot"]);
export const conversationTypeEnum = pgEnum("conversation_type", [
  "direct",
  "group",
]);
export const participantRoleEnum = pgEnum("participant_role", [
  "member",
  "admin",
  "owner",
]);
export const workspaceMemberRoleEnum = pgEnum("workspace_member_role", [
  "member",
  "admin",
  "owner",
]);
export const inviteStatusEnum = pgEnum("invite_status", [
  "pending",
  "accepted",
  "declined",
]);
export const botWorkspaceInviteStatusEnum = pgEnum(
  "bot_workspace_invite_status",
  ["pending", "accepted", "declined", "cancelled"],
);
export const botKindEnum = pgEnum("bot_kind", ["webhook", "hermes"]);
export const attachmentStatusEnum = pgEnum("attachment_status", [
  "pending_upload",
  "processing",
  "ready",
  "attached",
  "rejected",
  "deleting",
  "deleted",
]);

// -- Tables --

// pg-boss owns its private schema. These application-owned audit/receipt tables
// survive native job retention and must never be dropped during the cutover.
export const queueDeadLetters = pgTable('queue_dead_letters', {
  queue:text('queue').notNull(), id:uuid('id').notNull(), data:jsonb('data').notNull(),
  singletonKey:text('singleton_key'), attempts:integer('attempts').notNull(), error:jsonb('error'),
  createdAt:timestamp('created_at',{withTimezone:true}).notNull(),
  deadAt:timestamp('dead_at',{withTimezone:true}).notNull().defaultNow(),
  replayId:uuid('replay_id'), replayedAt:timestamp('replayed_at',{withTimezone:true}),
}, t=>[primaryKey({columns:[t.queue,t.id]})]);
export const queueLegacyImports = pgTable('queue_legacy_imports', {
  source:text('source').notNull(), id:text('id').notNull(), queue:text('queue').notNull(),
  jobId:uuid('job_id').notNull(), importedAt:timestamp('imported_at',{withTimezone:true}).notNull().defaultNow(),
}, t=>[primaryKey({columns:[t.source,t.id]})]);

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    email: varchar("email", { length: 255 }),
    type: userTypeEnum("type").notNull().default("human"),
    avatar: text("avatar"),
    emailVerified: boolean("email_verified").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("users_email_idx").on(t.email),
    index("users_type_idx").on(t.type),
  ]
);

export const workspaces = pgTable("workspaces", {
  id: varchar("id", { length: 100 }).primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  createdById: uuid("created_by_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

export const workspaceMembers = pgTable(
  "workspace_members",
  {
    workspaceId: varchar("workspace_id", { length: 100 })
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: workspaceMemberRoleEnum("role").notNull().default("member"),
    joinedAt: timestamp("joined_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index("wm_workspace_id_idx").on(t.workspaceId),
    index("wm_user_id_idx").on(t.userId),
  ]
);

export const workspaceInvites = pgTable(
  "workspace_invites",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: varchar("workspace_id", { length: 100 })
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    inviterId: uuid("inviter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    inviteeId: uuid("invitee_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: inviteStatusEnum("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("wi_workspace_id_idx").on(t.workspaceId),
    index("wi_invitee_id_idx").on(t.inviteeId),
    index("wi_inviter_id_idx").on(t.inviterId),
    uniqueIndex("wi_workspace_invitee_status_idx").on(
      t.workspaceId,
      t.inviteeId,
      t.status
    ),
  ]
);

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    title: varchar("title", { length: 255 }),
    type: conversationTypeEnum("type").notNull(),
    workspaceId: varchar("workspace_id", { length: 100 }).references(
      () => workspaces.id,
      { onDelete: "cascade" }
    ),
    name: varchar("name", { length: 100 }),
    isPrivate: boolean("is_private").notNull().default(false),
    // Set while a channel is archived: read-only and out of the active list.
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("conversations_workspace_id_idx").on(t.workspaceId),
    uniqueIndex("conversations_workspace_name_idx").on(t.workspaceId, t.name),
  ]
);

export const conversationParticipants = pgTable(
  "conversation_participants",
  {
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: participantRoleEnum("role").notNull().default("member"),
    joinedAt: timestamp("joined_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.conversationId, t.userId] }),
    index("cp_conversation_id_idx").on(t.conversationId),
    index("cp_user_id_idx").on(t.userId),
  ]
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id").references(() => conversationThreads.id, {
      onDelete: "set null",
    }),
    /**
     * Reply threads (Slack-style): a reply points at its root message. Only
     * one level deep; a reply always shares its root's conversation and task.
     * Unrelated to `threadId`, which is a Hermes task.
     */
    parentMessageId: uuid("parent_message_id"),
    /** A reply that is also shown in the conversation's main timeline. */
    alsoSentToConversation: boolean("also_sent_to_conversation")
      .notNull()
      .default(false),
    /** On a root message: its reply count, kept in the reply's transaction. */
    replyCount: integer("reply_count").notNull().default(0),
    /** On a root message: when the newest reply was sent. */
    lastReplyAt: timestamp("last_reply_at", { withTimezone: true }),
    senderId: uuid("sender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientMessageId: varchar("client_message_id", { length: 255 }),
    /**
     * Readable text. For a "parts-v1" message the server derives it from
     * `parts` in the send transaction; it is never a second authoring source.
     */
    content: text("content").notNull(),
    /**
     * "legacy-text": `content` is the source and mentions are matched by
     * name. "parts-v1": `parts` holds the ordered text and user references
     * (with a label snapshot) that the author picked. Old rows stay legacy.
     */
    contentFormat: varchar("content_format", { length: 20 })
      .$type<MessageContentFormat>()
      .notNull()
      .default("legacy-text"),
    parts: jsonb("parts").$type<ChatMessagePart[]>(),
    /**
     * An agent's progress update ("⏳ Working — 5 min"), not its answer. It
     * creates no unread rows and only notifies people who opted in.
     */
    interim: boolean("interim").notNull().default(false),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    // Set on the first edit only. Preserve send retry and pending mention
    // delivery semantics without retaining any previous message text.
    originalBodyHash: varchar("original_body_hash", { length: 64 }),
    originalMentionIds: uuid("original_mention_ids").array(),
    // Keep the source ID for deleted-card rendering and exact send retries.
    // The FK-protected live relation (including selected text) is below.
    quoteSourceId: uuid("quote_source_id"),
    quoteSelectionHash: varchar("quote_selection_hash", { length: 64 }),
    // Destination-owned snapshot, intentionally without an FK to the source.
    forwarded: jsonb("forwarded").$type<MessageForward>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("messages_conversation_id_idx").on(t.conversationId),
    index("messages_thread_id_idx").on(t.threadId),
    index("messages_sender_id_idx").on(t.senderId),
    index("messages_created_at_idx").on(t.createdAt),
    // Ordered reads of one conversation (history, search context).
    index("messages_conversation_created_idx").on(t.conversationId, t.createdAt, t.id),
    // Ordered reads of one reply thread, and per-root reply summaries.
    index("messages_parent_created_idx").on(t.parentMessageId, t.createdAt, t.id),
    foreignKey({
      name: "messages_parent_message_id_fk",
      columns: [t.parentMessageId],
      foreignColumns: [t.id],
    }).onDelete("cascade"),
    // Case-insensitive substring search (ILIKE) over message text.
    index("messages_content_trgm_idx").using("gin", t.content.op("gin_trgm_ops")),
    index("messages_forwarded_text_trgm_idx")
      .using("gin", sql`(${t.forwarded} ->> 'text') gin_trgm_ops`)
      .where(sql`${t.forwarded} IS NOT NULL`),
    uniqueIndex("messages_sender_client_message_idx").on(
      t.senderId,
      t.clientMessageId,
    ),
  ]
);

/** Exists only while BOTH messages exist. Never keep a deleted source's text. */
export const messageQuotes = pgTable("message_quotes", {
  messageId: uuid("message_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
  sourceId: uuid("source_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  selection: varchar("selection", { length: 4000 }),
  sourceEditedAt: timestamp("source_edited_at", { withTimezone: true }),
}, (t) => [index("message_quotes_source_idx").on(t.sourceId)]);

/** Retire a send key on hard deletion without retaining any message data. */
export const deletedMessageKeys = pgTable(
  "deleted_message_keys",
  {
    senderId: uuid("sender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientMessageId: varchar("client_message_id", { length: 255 }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.senderId, t.clientMessageId] })],
);

export const messageReactions = pgTable(
  "message_reactions",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emoji: varchar("emoji", { length: 32 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.userId, t.emoji] }),
    index("message_reactions_message_emoji_idx").on(t.messageId, t.emoji),
    index("message_reactions_user_id_idx").on(t.userId),
  ]
);

// Who follows a reply thread. Following decides who gets unread state and
// notifications for replies: the root's author, everyone who replied or was
// @mentioned in it, and (in direct conversations) both people. An explicit
// unfollow is kept as `following = false` so it is not silently undone.
export const messageThreadFollowers = pgTable(
  "message_thread_followers",
  {
    rootMessageId: uuid("root_message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    following: boolean("following").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    primaryKey({ columns: [t.rootMessageId, t.userId] }),
    foreignKey({
      name: "message_thread_followers_participant_fk",
      columns: [t.conversationId, t.userId],
      foreignColumns: [
        conversationParticipants.conversationId,
        conversationParticipants.userId,
      ],
    }).onDelete("cascade"),
    index("message_thread_followers_user_idx").on(t.userId, t.following),
  ],
);

// Durable, bounded unread state. A row exists only while a human participant
// has not read the corresponding message; marking messages read deletes rows.
export const messageUnreads = pgTable(
  "message_unreads",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Reopening a read message must not revive its delayed push notification.
    manualOnly: boolean("manual_only").notNull().default(false),
    manualAnchor: boolean("manual_anchor").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.userId] }),
    foreignKey({
      name: "message_unreads_participant_fk",
      columns: [t.conversationId, t.userId],
      foreignColumns: [
        conversationParticipants.conversationId,
        conversationParticipants.userId,
      ],
    }).onDelete("cascade"),
    index("message_unreads_user_conversation_idx").on(
      t.userId,
      t.conversationId,
    ),
    index("message_unreads_user_created_at_idx").on(t.userId, t.createdAt),
  ],
);

export const eventOutbox = pgTable(
  "event_outbox",
  {
    id: uuid("id").primaryKey(),
    eventType: varchar("event_type", { length: 255 }).notNull(),
    eventVersion: integer("event_version").notNull(),
    aggregateType: varchar("aggregate_type", { length: 100 }).notNull(),
    aggregateId: varchar("aggregate_id", { length: 255 }).notNull(),
    actorType: varchar("actor_type", { length: 100 }),
    actorId: varchar("actor_id", { length: 255 }),
    tenantId: varchar("tenant_id", { length: 100 }),
    correlationId: varchar("correlation_id", { length: 255 }),
    causationId: varchar("causation_id", { length: 255 }),
    partitionKey: varchar("partition_key", { length: 255 }).notNull(),
    event: jsonb("event").$type<DomainEventEnvelope>().notNull(),
    availableAt: timestamp("available_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    deadAt: timestamp("dead_at", { withTimezone: true }),
    attempts: integer("attempts").default(0).notNull(),
    lastError: text("last_error"),
    lockedBy: varchar("locked_by", { length: 255 }),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("event_outbox_pending_idx").on(
      t.publishedAt,
      t.deadAt,
      t.availableAt,
      t.createdAt,
    ),
    index("event_outbox_lock_idx").on(t.publishedAt, t.deadAt, t.lockedAt),
    index("event_outbox_partition_order_idx").on(
      t.partitionKey,
      t.publishedAt,
      t.deadAt,
      t.createdAt,
      t.id,
    ),
    index("event_outbox_aggregate_idx").on(t.aggregateType, t.aggregateId),
    index("event_outbox_correlation_idx").on(t.correlationId),
    index("event_outbox_published_retention_idx").on(t.publishedAt),
  ],
);

export const bots = pgTable(
  "bots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    webhookUrl: text("webhook_url"),
    webhookSecret: varchar("webhook_secret", { length: 128 }).notNull(),
    kind: botKindEnum("kind").notNull().default("webhook"),
    attachmentAccess: boolean("attachment_access").notNull().default(true),
    commandsJson: jsonb("commands_json").$type<BotCommandPublic[]>(),
    // The owner's avatar picks; null keeps the default derived from userId.
    avatarShape: varchar("avatar_shape", { length: 32 }),
    avatarColor: varchar("avatar_color", { length: 16 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("bots_user_id_idx").on(t.userId),
    index("bots_owner_id_idx").on(t.ownerId),
  ]
);

export const botWorkspaceInvites = pgTable(
  "bot_workspace_invites",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: varchar("workspace_id", { length: 100 })
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    requesterId: uuid("requester_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: botWorkspaceInviteStatusEnum("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("bwi_workspace_id_idx").on(t.workspaceId),
    index("bwi_bot_id_idx").on(t.botId),
    index("bwi_requester_id_idx").on(t.requesterId),
    uniqueIndex("bwi_workspace_bot_pending_idx")
      .on(t.workspaceId, t.botId)
      .where(sql`${t.status} = 'pending'`),
  ],
);

export const hermesBotConfigs = pgTable("hermes_bot_configs", {
  botId: uuid("bot_id")
    .primaryKey()
    .references(() => bots.id, { onDelete: "cascade" }),
  baseUrl: text("base_url"),
  apiKeyEncrypted: text("api_key_encrypted"),
  defaultMode: varchar("default_mode", { length: 20 }).notNull().default("run"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

export const botInvocations = pgTable(
  "bot_invocations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id").references(() => conversationThreads.id, {
      onDelete: "set null",
    }),
    triggerMessageId: uuid("trigger_message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    responseMessageId: uuid("response_message_id").references(
      () => messages.id,
      { onDelete: "set null" }
    ),
    adapterKind: varchar("adapter_kind", { length: 20 }).notNull(),
    status: varchar("status", { length: 20 }).notNull().default("queued"),
    externalRunId: text("external_run_id"),
    requestJson: jsonb("request_json").$type<Record<string, unknown>>(),
    responseJson: jsonb("response_json").$type<Record<string, unknown>>(),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("bot_invocations_bot_id_idx").on(t.botId),
    index("bot_invocations_conversation_id_idx").on(t.conversationId),
    index("bot_invocations_thread_id_idx").on(t.threadId),
    index("bot_invocations_trigger_message_id_idx").on(t.triggerMessageId),
    index("bot_invocations_status_idx").on(t.status),
    uniqueIndex("bot_invocations_bot_trigger_idx").on(
      t.botId,
      t.triggerMessageId
    ),
  ]
);

/**
 * A named group of task threads inside one conversation. Projects only
 * organize; deleting one leaves its tasks in place without a project.
 */
export const taskProjects = pgTable(
  "task_projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 100 }).notNull(),
    createdById: uuid("created_by_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("task_projects_conversation_idx").on(t.conversationId, t.createdAt),
    uniqueIndex("task_projects_conversation_name_idx").on(
      t.conversationId,
      sql`lower(${t.name})`,
    ),
  ],
);

export const conversationThreads = pgTable(
  "conversation_threads",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    // The service keeps a thread's project inside the thread's conversation.
    projectId: uuid("project_id").references(() => taskProjects.id, {
      onDelete: "set null",
    }),
    title: varchar("title", { length: 255 }).notNull(),
    status: varchar("status", { length: 20 }).notNull().default("active"),
    branchPending: boolean("branch_pending").notNull().default(false),
    branchFromThreadId: uuid("branch_from_thread_id"),
    createdById: uuid("created_by_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("conversation_threads_conversation_id_idx").on(t.conversationId),
    index("conversation_threads_bot_id_idx").on(t.botId),
    index("conversation_threads_conversation_activity_idx").on(
      t.conversationId,
      t.lastActivityAt,
      t.id,
    ),
    index("conversation_threads_last_activity_idx").on(t.lastActivityAt),
    index("conversation_threads_project_idx").on(t.projectId),
    foreignKey({
      name: "conversation_threads_branch_from_thread_id_fk",
      columns: [t.branchFromThreadId],
      foreignColumns: [t.id],
    }).onDelete("set null"),
  ],
);

/**
 * A bot's request for a human decision: approve a command, answer a question,
 * review something. Content is immutable after creation; only the lifecycle
 * columns change. PostgreSQL is authoritative, so an answer survives API,
 * Redis and bot restarts and is delivered at least once through the outbox.
 */
export const botRequests = pgTable(
  "bot_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id").references(() => conversationThreads.id, {
      onDelete: "set null",
    }),
    invocationId: uuid("invocation_id").references(() => botInvocations.id, {
      onDelete: "set null",
    }),
    clientKey: varchar("client_key", { length: 255 }).notNull(),
    kind: varchar("kind", { length: 20 }).notNull(),
    title: varchar("title", { length: 300 }).notNull(),
    body: text("body"),
    details: jsonb("details").$type<Record<string, unknown>>(),
    responseSpec: jsonb("response_spec")
      .$type<Record<string, unknown>>()
      .notNull(),
    orderGroup: varchar("order_group", { length: 255 }),
    audienceUserId: uuid("audience_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    status: varchar("status", { length: 20 }).notNull().default("open"),
    answer: jsonb("answer").$type<Record<string, unknown>>(),
    answeredBy: uuid("answered_by").references(() => users.id, {
      onDelete: "set null",
    }),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    deliveryApplied: boolean("delivery_applied"),
    deliveryNote: varchar("delivery_note", { length: 500 }),
    cancelReason: varchar("cancel_reason", { length: 500 }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("bot_requests_bot_client_key_idx").on(t.botId, t.clientKey),
    index("bot_requests_conversation_status_idx").on(t.conversationId, t.status),
    index("bot_requests_bot_status_idx").on(t.botId, t.status),
    index("bot_requests_audience_status_idx").on(t.audienceUserId, t.status),
    index("bot_requests_invocation_idx").on(t.invocationId),
    index("bot_requests_open_expiry_idx")
      .on(t.expiresAt)
      .where(sql`${t.status} = 'open' AND ${t.expiresAt} IS NOT NULL`),
  ],
);

/**
 * PostgreSQL is authoritative for attachment ownership and lifecycle. The
 * object-store coordinates below are private implementation details and must
 * never be serialized into messages, events, webhooks, or logs.
 */
export const attachments = pgTable(
  "attachments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    uploaderId: uuid("uploader_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    fileName: varchar("file_name", { length: 255 }).notNull(),
    declaredMediaType: varchar("declared_media_type", { length: 255 }).notNull(),
    declaredSizeBytes: integer("declared_size_bytes").notNull(),
    declaredChecksumSha256: varchar("declared_checksum_sha256", {
      length: 64,
    }).notNull(),
    verifiedMediaType: varchar("verified_media_type", { length: 255 }),
    verifiedSizeBytes: integer("verified_size_bytes"),
    verifiedChecksumSha256: varchar("verified_checksum_sha256", {
      length: 64,
    }),
    width: integer("width"),
    height: integer("height"),
    status: attachmentStatusEnum("status")
      .notNull()
      .default("pending_upload"),
    quarantineKey: text("quarantine_key").notNull(),
    quarantineVersionId: text("quarantine_version_id"),
    cleanKey: text("clean_key"),
    cleanVersionId: text("clean_version_id"),
    failureReason: varchar("failure_reason", { length: 255 }),
    uploadExpiresAt: timestamp("upload_expires_at", { withTimezone: true })
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    processingAt: timestamp("processing_at", { withTimezone: true }),
    readyAt: timestamp("ready_at", { withTimezone: true }),
    attachedAt: timestamp("attached_at", { withTimezone: true }),
    rejectedAt: timestamp("rejected_at", { withTimezone: true }),
    deletingAt: timestamp("deleting_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("attachments_conversation_idx").on(t.conversationId),
    index("attachments_uploader_idx").on(t.uploaderId),
    index("attachments_status_expiry_idx").on(t.status, t.expiresAt),
  ],
);

export const messageAttachments = pgTable(
  "message_attachments",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    attachmentId: uuid("attachment_id")
      .notNull()
      .references(() => attachments.id, { onDelete: "restrict" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.position] }),
    uniqueIndex("message_attachments_attachment_idx").on(t.attachmentId),
    uniqueIndex("message_attachments_message_attachment_idx").on(
      t.messageId,
      t.attachmentId,
    ),
  ],
);

// Better Auth owns human sessions and credentials as well as bot API keys.
export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("session_token_idx").on(t.token),
    index("session_user_id_idx").on(t.userId),
  ]
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      withTimezone: true,
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("account_provider_account_idx").on(
      t.providerId,
      t.accountId,
    ),
    index("account_user_id_idx").on(t.userId),
  ]
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("verification_identifier_idx").on(t.identifier)]
);

// Better Auth API-key plugin storage. The raw credential is returned once and
// only its hash is stored here. Bot users have one credential; human users may
// own multiple named personal access tokens under the personal configuration.
export const apikey = pgTable(
  "apikey",
  {
    id: text("id").primaryKey(),
    configId: text("config_id").notNull().default("default"),
    name: text("name"),
    start: text("start"),
    prefix: text("prefix"),
    key: text("key").notNull(),
    referenceId: uuid("reference_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    refillInterval: integer("refill_interval"),
    refillAmount: integer("refill_amount"),
    lastRefillAt: timestamp("last_refill_at", { withTimezone: true }),
    enabled: boolean("enabled").notNull().default(true),
    rateLimitEnabled: boolean("rate_limit_enabled").notNull().default(true),
    rateLimitTimeWindow: integer("rate_limit_time_window"),
    rateLimitMax: integer("rate_limit_max"),
    requestCount: integer("request_count").notNull().default(0),
    remaining: integer("remaining"),
    lastRequest: timestamp("last_request", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
    permissions: text("permissions"),
    metadata: text("metadata"),
  },
  (t) => [
    uniqueIndex("apikey_key_idx").on(t.key),
    uniqueIndex("apikey_bot_reference_idx")
      .on(t.configId, t.referenceId)
      .where(sql`${t.configId} = 'bot'`),
    index("apikey_reference_id_idx").on(t.referenceId),
  ]
);

/**
 * One Web Push subscription per browser. It belongs to the exact signed-in
 * session that registered it: logging out (or the session expiring) removes the
 * device, so a shared browser never receives a previous account's messages.
 * The endpoint is a capability URL; it must never be logged.
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => session.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: varchar("p256dh", { length: 128 }).notNull(),
    auth: varchar("auth", { length: 64 }).notNull(),
    // The VAPID public key the browser subscribed with. After a key rotation
    // the push service rejects old subscriptions, so they are skipped.
    applicationServerKey: varchar("application_server_key", {
      length: 128,
    }).notNull(),
    userAgent: varchar("user_agent", { length: 255 }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    failureCount: integer("failure_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("push_subscriptions_endpoint_idx").on(t.endpoint),
    index("push_subscriptions_user_idx").on(t.userId),
    index("push_subscriptions_session_idx").on(t.sessionId),
  ],
);

/** Account-wide choices for background (push) notifications. */
export const notificationPreferences = pgTable("notification_preferences", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  directMessages: boolean("direct_messages").notNull().default(true),
  mentions: boolean("mentions").notNull().default(true),
  agentReplies: boolean("agent_replies").notNull().default(true),
  agentRequests: boolean("agent_requests").notNull().default(true),
  /** Also notify for agents' progress updates, not only finished work. */
  agentProgress: boolean("agent_progress").notNull().default(false),
  /** Replies in threads you follow. */
  threadReplies: boolean("thread_replies").notNull().default(true),
  showPreviews: boolean("show_previews").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

// Shared Better Auth rate-limit state. Database storage keeps enforcement
// consistent and atomic across API replicas.
export const rateLimit = pgTable(
  "rate_limit",
  {
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    count: integer("count").notNull(),
    lastRequest: bigint("last_request", { mode: "number" }).notNull(),
  },
  (t) => [uniqueIndex("rate_limit_key_idx").on(t.key)],
);

export const workspaceProviderEnum = pgEnum("workspace_provider", [
  "openrouter",
  "codex",
  "glm",
  "featherless",
]);

export const workspaceConfigs = pgTable("workspace_configs", {
  workspaceId: varchar("workspace_id", { length: 100 })
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  provider: workspaceProviderEnum("provider"),
  openrouterApiKey: text("openrouter_api_key"),
  openrouterModel: text("openrouter_model"),
  codexModel: text("codex_model"),
  glmApiKey: text("glm_api_key"),
  glmModel: text("glm_model"),
  featherlessApiKey: text("featherless_api_key"),
  featherlessModel: text("featherless_model"),
  reasoningEffort: varchar("reasoning_effort", { length: 20 }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

// -- Relations --

export const usersRelations = relations(users, ({ many }) => ({
  participations: many(conversationParticipants),
  messages: many(messages),
  sessions: many(session),
  accounts: many(account),
  apiKeys: many(apikey),
  workspaceMemberships: many(workspaceMembers),
  ownedBots: many(bots, { relationName: "botOwner" }),
  uploadedAttachments: many(attachments),
}));

export const workspacesRelations = relations(workspaces, ({ one, many }) => ({
  createdBy: one(users, {
    fields: [workspaces.createdById],
    references: [users.id],
  }),
  members: many(workspaceMembers),
  conversations: many(conversations),
  config: one(workspaceConfigs, {
    fields: [workspaces.id],
    references: [workspaceConfigs.workspaceId],
  }),
}));

export const workspaceConfigsRelations = relations(
  workspaceConfigs,
  ({ one }) => ({
    workspace: one(workspaces, {
      fields: [workspaceConfigs.workspaceId],
      references: [workspaces.id],
    }),
  })
);

export const workspaceMembersRelations = relations(
  workspaceMembers,
  ({ one }) => ({
    workspace: one(workspaces, {
      fields: [workspaceMembers.workspaceId],
      references: [workspaces.id],
    }),
    user: one(users, {
      fields: [workspaceMembers.userId],
      references: [users.id],
    }),
  })
);

export const workspaceInvitesRelations = relations(
  workspaceInvites,
  ({ one }) => ({
    workspace: one(workspaces, {
      fields: [workspaceInvites.workspaceId],
      references: [workspaces.id],
    }),
    inviter: one(users, {
      fields: [workspaceInvites.inviterId],
      references: [users.id],
      relationName: "inviter",
    }),
    invitee: one(users, {
      fields: [workspaceInvites.inviteeId],
      references: [users.id],
      relationName: "invitee",
    }),
  })
);

export const conversationsRelations = relations(
  conversations,
  ({ one, many }) => ({
    participants: many(conversationParticipants),
    messages: many(messages),
    threads: many(conversationThreads),
    attachments: many(attachments),
    workspace: one(workspaces, {
      fields: [conversations.workspaceId],
      references: [workspaces.id],
    }),
  })
);

export const conversationParticipantsRelations = relations(
  conversationParticipants,
  ({ one }) => ({
    conversation: one(conversations, {
      fields: [conversationParticipants.conversationId],
      references: [conversations.id],
    }),
    user: one(users, {
      fields: [conversationParticipants.userId],
      references: [users.id],
    }),
  })
);

export const messagesRelations = relations(messages, ({ one, many }) => ({
  conversation: one(conversations, {
    fields: [messages.conversationId],
    references: [conversations.id],
  }),
  thread: one(conversationThreads, {
    fields: [messages.threadId],
    references: [conversationThreads.id],
  }),
  sender: one(users, {
    fields: [messages.senderId],
    references: [users.id],
  }),
  attachments: many(messageAttachments),
  unreads: many(messageUnreads),
}));

export const messageUnreadsRelations = relations(messageUnreads, ({ one }) => ({
  message: one(messages, {
    fields: [messageUnreads.messageId],
    references: [messages.id],
  }),
  conversation: one(conversations, {
    fields: [messageUnreads.conversationId],
    references: [conversations.id],
  }),
  user: one(users, {
    fields: [messageUnreads.userId],
    references: [users.id],
  }),
}));

export const attachmentsRelations = relations(
  attachments,
  ({ one, many }) => ({
    conversation: one(conversations, {
      fields: [attachments.conversationId],
      references: [conversations.id],
    }),
    uploader: one(users, {
      fields: [attachments.uploaderId],
      references: [users.id],
    }),
    messageLinks: many(messageAttachments),
  }),
);

export const messageAttachmentsRelations = relations(
  messageAttachments,
  ({ one }) => ({
    message: one(messages, {
      fields: [messageAttachments.messageId],
      references: [messages.id],
    }),
    attachment: one(attachments, {
      fields: [messageAttachments.attachmentId],
      references: [attachments.id],
    }),
  }),
);

export const botsRelations = relations(bots, ({ one }) => ({
  user: one(users, {
    fields: [bots.userId],
    references: [users.id],
    relationName: "botUser",
  }),
  owner: one(users, {
    fields: [bots.ownerId],
    references: [users.id],
    relationName: "botOwner",
  }),
}));

export const botInvocationsRelations = relations(
  botInvocations,
  ({ one }) => ({
    bot: one(bots, {
      fields: [botInvocations.botId],
      references: [bots.id],
    }),
    conversation: one(conversations, {
      fields: [botInvocations.conversationId],
      references: [conversations.id],
    }),
    thread: one(conversationThreads, {
      fields: [botInvocations.threadId],
      references: [conversationThreads.id],
    }),
    triggerMessage: one(messages, {
      fields: [botInvocations.triggerMessageId],
      references: [messages.id],
    }),
    responseMessage: one(messages, {
      fields: [botInvocations.responseMessageId],
      references: [messages.id],
    }),
  })
);

export const conversationThreadsRelations = relations(
  conversationThreads,
  ({ one, many }) => ({
    conversation: one(conversations, {
      fields: [conversationThreads.conversationId],
      references: [conversations.id],
    }),
    bot: one(bots, {
      fields: [conversationThreads.botId],
      references: [bots.id],
    }),
    createdBy: one(users, {
      fields: [conversationThreads.createdById],
      references: [users.id],
    }),
    project: one(taskProjects, {
      fields: [conversationThreads.projectId],
      references: [taskProjects.id],
    }),
    messages: many(messages),
    invocations: many(botInvocations),
  }),
);

export const taskProjectsRelations = relations(
  taskProjects,
  ({ one, many }) => ({
    conversation: one(conversations, {
      fields: [taskProjects.conversationId],
      references: [conversations.id],
    }),
    threads: many(conversationThreads),
  }),
);

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(users, {
    fields: [session.userId],
    references: [users.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(users, {
    fields: [account.userId],
    references: [users.id],
  }),
}));

export const apikeyRelations = relations(apikey, ({ one }) => ({
  user: one(users, {
    fields: [apikey.referenceId],
    references: [users.id],
  }),
}));
