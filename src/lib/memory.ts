import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { newId } from "./crypto.js";

export const MAX_WORKSTREAMS = 100;
export const RECALLED_WORKSTREAMS = 8;

export async function readProfile(userId: string) {
  const [row] = await db().select().from(schema.profiles).where(eq(schema.profiles.userId, userId));
  return row?.data ?? {};
}

/** Patch profile fields; a null value removes the field. */
export async function patchProfile(userId: string, patch: Record<string, string | null>) {
  const current = await readProfile(userId);
  const next: Record<string, string> = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete next[k];
    else next[k] = v;
  }
  await db()
    .insert(schema.profiles)
    .values({ userId, data: next })
    .onConflictDoUpdate({ target: schema.profiles.userId, set: { data: next, updatedAt: new Date() } });
  return next;
}

export async function forgetProfile(userId: string) {
  await db().delete(schema.profiles).where(eq(schema.profiles.userId, userId));
}

export async function recallWorkstreams(userId: string) {
  return db()
    .select({
      id: schema.workstreams.id,
      title: schema.workstreams.title,
      status: schema.workstreams.status,
      body: schema.workstreams.body,
      revision: schema.workstreams.revision,
      updatedAt: schema.workstreams.updatedAt,
    })
    .from(schema.workstreams)
    .where(
      and(
        eq(schema.workstreams.userId, userId),
        inArray(schema.workstreams.status, ["active", "waiting"]),
      ),
    )
    .orderBy(desc(schema.workstreams.updatedAt))
    .limit(RECALLED_WORKSTREAMS);
}

export async function listWorkstreams(userId: string) {
  return db()
    .select({
      id: schema.workstreams.id,
      title: schema.workstreams.title,
      status: schema.workstreams.status,
      revision: schema.workstreams.revision,
    })
    .from(schema.workstreams)
    .where(and(eq(schema.workstreams.userId, userId), ne(schema.workstreams.status, "forgotten")))
    .orderBy(desc(schema.workstreams.updatedAt));
}

type SaveInput = {
  id?: string;
  revision?: number;
  title: string;
  status: "active" | "waiting" | "done";
  body: string;
};

export async function saveWorkstream(userId: string, input: SaveInput) {
  const d = db();
  if (!input.id) {
    const [{ count } = { count: 0 }] = await d
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.workstreams)
      .where(and(eq(schema.workstreams.userId, userId), ne(schema.workstreams.status, "forgotten")));
    if (count >= MAX_WORKSTREAMS) {
      return { ok: false as const, error: "At capacity (100). Ask the user which workstream to forget." };
    }
    const id = newId();
    await d.insert(schema.workstreams).values({ id, userId, ...input, revision: 1 });
    return { ok: true as const, id, revision: 1 };
  }
  if (input.revision === undefined) return { ok: false as const, error: "Updating requires the current revision." };
  const updated = await d
    .update(schema.workstreams)
    .set({
      title: input.title,
      status: input.status,
      body: input.body,
      revision: input.revision + 1,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.workstreams.userId, userId),
        eq(schema.workstreams.id, input.id),
        eq(schema.workstreams.revision, input.revision),
      ),
    )
    .returning({ revision: schema.workstreams.revision });
  if (updated.length === 0) return { ok: false as const, error: "Revision conflict or not found; recall again." };
  return { ok: true as const, id: input.id, revision: updated[0]!.revision };
}

/** Forgetting removes content but keeps a tombstone row. */
export async function forgetWorkstream(userId: string, id: string) {
  await db()
    .update(schema.workstreams)
    .set({ status: "forgotten", title: "(forgotten)", body: "", updatedAt: new Date() })
    .where(and(eq(schema.workstreams.userId, userId), eq(schema.workstreams.id, id)));
}
