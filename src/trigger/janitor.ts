import { logger, schedules } from "@trigger.dev/sdk";
import { and, inArray, isNotNull, lt } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { deleteBrowser } from "../lib/kernel.js";

/** Closes browsers left open for approvals/OTP that nobody came back to. */
export const browserJanitor = schedules.task({
  id: "browser-janitor",
  cron: "*/30 * * * *",
  run: async () => {
    const cutoff = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const stale = await db()
      .select({ id: schema.browserTasks.id, sessionId: schema.browserTasks.browserSessionId })
      .from(schema.browserTasks)
      .where(and(isNotNull(schema.browserTasks.browserSessionId), lt(schema.browserTasks.updatedAt, cutoff)));
    for (const task of stale) {
      if (task.sessionId) await deleteBrowser(task.sessionId).catch((e: unknown) => logger.warn("delete failed", { e }));
    }
    if (stale.length) {
      await db()
        .update(schema.browserTasks)
        .set({ browserSessionId: null, liveViewUrl: null })
        .where(inArray(schema.browserTasks.id, stale.map((t) => t.id)));
    }
    return { closed: stale.length };
  },
});
