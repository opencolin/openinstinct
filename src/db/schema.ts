import {
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });
const ts = (name: string) =>
  timestamp(name, { withTimezone: true, precision: 3 }).defaultNow().notNull();

/** A person, identified by the verified phone number Linq delivers. */
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  phone: text("phone").notNull().unique(),
  createdAt: ts("created_at"),
});

/** One iMessage conversation. `pendingTokenId` is the trigger.dev waitpoint a turn is blocked on. */
export const threads = pgTable("threads", {
  id: text("id").primaryKey(), // Linq chat id
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  pendingTokenId: text("pending_token_id"),
  pendingKind: text("pending_kind", { enum: ["question", "approval"] }),
  updatedAt: ts("updated_at"),
});

/** Coordinator transcript stored as AI SDK ModelMessages. */
export const messages = pgTable(
  "messages",
  {
    id: serial("id").primaryKey(),
    threadId: text("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    message: jsonb("message").notNull(),
    createdAt: ts("created_at"),
  },
  (t) => [index("messages_thread_idx").on(t.threadId, t.id)],
);

export const vaultKinds = ["login", "payment", "address", "contact"] as const;
export type VaultKind = (typeof vaultKinds)[number];

/** Encrypted vault. Only id/kind/label/origin/hint are ever shown to a model. */
export const vaultItems = pgTable(
  "vault_items",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: vaultKinds }).notNull(),
    label: text("label").notNull(),
    origin: text("origin"),
    hint: text("hint").notNull().default(""),
    ciphertext: text("ciphertext").notNull(),
    createdAt: ts("created_at"),
    updatedAt: ts("updated_at"),
  },
  (t) => [index("vault_items_user_idx").on(t.userId)],
);

/** Model-readable personal info (name, address, preferences). Never secrets. */
export const profiles = pgTable("profiles", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  data: jsonb("data").$type<Record<string, string>>().notNull().default({}),
  updatedAt: ts("updated_at"),
});

/** Durable goals, decisions and unfinished steps (max 100 per user). */
export const workstreams = pgTable(
  "workstreams",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    status: text("status", { enum: ["active", "waiting", "done", "forgotten"] }).notNull(),
    body: text("body").notNull(),
    revision: integer("revision").notNull().default(1),
    updatedAt: ts("updated_at"),
  },
  (t) => [index("workstreams_user_idx").on(t.userId, t.updatedAt)],
);

/** User-created recurring or one-time jobs, backed by trigger.dev schedules / delayed runs. */
export const jobs = pgTable("jobs", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  threadId: text("thread_id")
    .notNull()
    .references(() => threads.id, { onDelete: "cascade" }),
  prompt: text("prompt").notNull(),
  timing: jsonb("timing").$type<JobTiming>().notNull(),
  status: text("status", { enum: ["active", "paused", "deleted", "done"] }).notNull(),
  triggerRef: text("trigger_ref"), // schedule id (cron) or run id (once)
  createdAt: ts("created_at"),
});

export type JobTiming =
  | { type: "once"; at: string }
  | { type: "cron"; cron: string; timezone: string };

/** A resumable browser-worker conversation and its live Kernel browser. */
export const browserTasks = pgTable("browser_tasks", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  summary: text("summary").notNull(),
  messages: jsonb("messages").$type<unknown[]>().notNull().default([]),
  browserSessionId: text("browser_session_id"),
  liveViewUrl: text("live_view_url"),
  vaultSelectors: jsonb("vault_selectors").$type<string[]>().notNull().default([]),
  updatedAt: ts("updated_at"),
});

/** Exact transaction terms the user said yes to. */
export const approvals = pgTable("approvals", {
  id: text("id").primaryKey(),
  threadId: text("thread_id")
    .notNull()
    .references(() => threads.id, { onDelete: "cascade" }),
  terms: jsonb("terms").$type<Record<string, string>>().notNull(),
  status: text("status", { enum: ["pending", "approved", "denied", "expired", "consumed"] }).notNull(),
  reply: text("reply"),
  createdAt: ts("created_at"),
});

/** Private images captured by the browser worker, served via signed URLs. */
export const artifacts = pgTable("artifacts", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  mimeType: text("mime_type").notNull(),
  label: text("label").notNull(),
  data: bytea("data").notNull(),
  createdAt: ts("created_at"),
});
