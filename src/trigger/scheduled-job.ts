import { logger, schedules, schemaTask } from "@trigger.dev/sdk";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/index.js";
import { agentTurn } from "./agent-turn.js";

async function runJob(jobId: string, finalRun: boolean) {
  const [job] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  if (!job || job.status !== "active") {
    logger.info("job not active; skipping", { jobId, status: job?.status });
    return;
  }
  if (finalRun) await db().update(schema.jobs).set({ status: "done" }).where(eq(schema.jobs.id, jobId));
  await agentTurn.trigger(
    { threadId: job.threadId, userId: job.userId, mode: "scheduled", text: job.prompt, jobId },
    { concurrencyKey: job.threadId, tags: [`job:${jobId}`, `thread:${job.threadId}`] },
  );
}

/** Recurring jobs: one imperative trigger.dev schedule per job (externalId = job id). */
export const scheduledJob = schedules.task({
  id: "scheduled-job",
  run: async (payload) => {
    if (!payload.externalId) throw new Error("Schedule is missing its job id.");
    await runJob(payload.externalId, false);
  },
});

/** One-time jobs: a delayed run, cancellable via runs.cancel. */
export const scheduledOnce = schemaTask({
  id: "scheduled-once",
  schema: z.object({ jobId: z.string() }),
  run: async ({ jobId }) => runJob(jobId, true),
});
