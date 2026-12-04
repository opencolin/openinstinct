import type { ModelMessage } from "ai";
import { desc, eq } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { newId } from "./crypto.js";

export async function upsertUserAndThread(phone: string, chatId: string) {
  const d = db();
  let [user] = await d.select().from(schema.users).where(eq(schema.users.phone, phone));
  if (!user) {
    [user] = await d
      .insert(schema.users)
      .values({ id: newId(), phone })
      .onConflictDoUpdate({ target: schema.users.phone, set: { phone } })
      .returning();
  }
  if (!user) throw new Error("Could not create user.");
  await d
    .insert(schema.threads)
    .values({ id: chatId, userId: user.id })
    .onConflictDoNothing();
  const [thread] = await d.select().from(schema.threads).where(eq(schema.threads.id, chatId));
  if (!thread || thread.userId !== user.id) throw new Error("Thread belongs to another user.");
  return { user, thread };
}

export async function getThread(threadId: string) {
  const [thread] = await db().select().from(schema.threads).where(eq(schema.threads.id, threadId));
  return thread;
}

export async function setPending(
  threadId: string,
  pending: { tokenId: string; kind: "question" | "approval" } | null,
) {
  await db()
    .update(schema.threads)
    .set({
      pendingTokenId: pending?.tokenId ?? null,
      pendingKind: pending?.kind ?? null,
      updatedAt: new Date(),
    })
    .where(eq(schema.threads.id, threadId));
}

/** Load the most recent history, starting at a user message so tool calls stay paired. */
export async function loadHistory(threadId: string, limit = 80): Promise<ModelMessage[]> {
  const rows = await db()
    .select({ message: schema.messages.message })
    .from(schema.messages)
    .where(eq(schema.messages.threadId, threadId))
    .orderBy(desc(schema.messages.id))
    .limit(limit);
  const history = rows.reverse().map((r) => r.message as ModelMessage);
  const firstUser = history.findIndex((m) => m.role === "user");
  return firstUser === -1 ? [] : history.slice(firstUser);
}

export async function appendHistory(threadId: string, messages: ModelMessage[]) {
  if (messages.length === 0) return;
  await db()
    .insert(schema.messages)
    .values(messages.map((message) => ({ threadId, message })));
}

export async function clearHistory(threadId: string) {
  await db().delete(schema.messages).where(eq(schema.messages.threadId, threadId));
}

