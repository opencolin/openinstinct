import { logger, schemaTask } from "@trigger.dev/sdk";
import { generateText, hasToolCall, isStepCount, type ModelMessage } from "ai";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { browserInstructions } from "../agent/instructions.js";
import { browserTools, redact, type WorkerState } from "../agent/browser-tools.js";
import { db, schema } from "../db/index.js";
import { browserModel } from "../lib/models.js";
import { newId } from "../lib/crypto.js";
import { deleteBrowser } from "../lib/kernel.js";

export type BrowserResult = {
  taskId: string;
  status: "success" | "failure";
  message: string;
  images: { id: string; label: string }[];
  browserOpen: boolean;
  liveViewUrl?: string;
};

/**
 * The browser-agent worker. Each call is one bounded assignment; passing a
 * taskId resumes the same worker transcript and Kernel browser, mirroring
 * OpenInstinct's resumable run_browser.
 */
export const browserWorker = schemaTask({
  id: "browser-worker",
  schema: z.object({
    userId: z.string(),
    taskId: z.string().optional(),
    message: z.string().min(1),
    threadId: z.string().optional(),
    approvalId: z.string().optional(),
  }),
  maxDuration: 1800,
  retry: { maxAttempts: 1 }, // never blindly repeat browser side effects
  queue: { name: "browser-workers", concurrencyLimit: 20 },
  run: async ({ userId, taskId, message, threadId, approvalId }): Promise<BrowserResult> => {
    const d = db();
    let [row] = taskId
      ? await d.select().from(schema.browserTasks).where(eq(schema.browserTasks.id, taskId))
      : [];
    if (row && row.userId !== userId) throw new Error("Task belongs to another user.");
    if (!row) {
      const summary = /^Task:\s*(.+)$/m.exec(message)?.[1]?.slice(0, 120) ?? "browser task";
      [row] = await d.insert(schema.browserTasks).values({ id: newId(), userId, summary }).returning();
    }
    if (!row) throw new Error("Could not create browser task.");

    const state: WorkerState = {
      userId,
      taskId: row.id,
      browserSessionId: row.browserSessionId,
      liveViewUrl: row.liveViewUrl,
      secrets: new Set(),
      paymentSite: await approvedPaymentSite(threadId, approvalId),
      paymentApproval: approvalId && threadId ? { id: approvalId, threadId, consumed: false } : null,
    };
    const prior = row.messages as ModelMessage[];
    const input: ModelMessage = {
      role: "user",
      content: state.browserSessionId
        ? `${message}\n\n(An existing browser from this task may still be open; call open_browser to reuse it and re-read the page.)`
        : message,
    };

    const result = await generateText({
      model: browserModel(),
      instructions: browserInstructions,
      messages: [...prior, input],
      tools: browserTools(state),
      toolCallConcurrency: 1,
      stopWhen: [hasToolCall("finish"), isStepCount(80)],
    });

    const finish = state.finish ?? {
      status: "failure" as const,
      message: redact(state, `Worker stopped without finishing. Last note: ${result.text.slice(0, 500)}`),
      keep_browser: true,
      image_ids: [],
    };

    if (!finish.keep_browser && state.browserSessionId) {
      await deleteBrowser(state.browserSessionId);
      state.browserSessionId = null;
      state.liveViewUrl = null;
    }

    const images = finish.image_ids.length
      ? await d
          .select({ id: schema.artifacts.id, label: schema.artifacts.label })
          .from(schema.artifacts)
          .where(and(eq(schema.artifacts.userId, userId), inArray(schema.artifacts.id, finish.image_ids)))
      : [];

    await d
      .update(schema.browserTasks)
      .set({
        messages: compact([...prior, input, ...result.responseMessages], state),
        browserSessionId: state.browserSessionId,
        liveViewUrl: state.liveViewUrl,
        updatedAt: new Date(),
      })
      .where(eq(schema.browserTasks.id, row.id));

    logger.info("browser task finished", { taskId: row.id, status: finish.status, steps: result.steps.length });
    return {
      taskId: row.id,
      status: finish.status,
      message: finish.message,
      images,
      browserOpen: Boolean(state.browserSessionId),
      liveViewUrl: state.browserSessionId ? (state.liveViewUrl ?? undefined) : undefined,
    };
  },
});

/** Drop screenshots and redact secrets before the transcript is persisted. */
function compact(messages: ModelMessage[], state: WorkerState): ModelMessage[] {
  const json = JSON.stringify(messages, (key, value: unknown) => {
    if (key === "png" && typeof value === "string") return "[screenshot omitted]";
    if (
      value &&
      typeof value === "object" &&
      "type" in value &&
      (value as { type: unknown }).type === "file" &&
      "mediaType" in value
    ) {
      return { type: "text", text: "[screenshot omitted]" };
    }
    return value;
  });
  return JSON.parse(redact(state, json)) as ModelMessage[];
}

/**
 * A card may only be filled for an approved purchase, on the approved checkout
 * site. The approval is consumed atomically on the first card fill (see
 * fill_from_vault), so one yes covers one checkout.
 */
async function approvedPaymentSite(threadId?: string, approvalId?: string) {
  if (!threadId || !approvalId) return null;
  const [approval] = await db()
    .select({ status: schema.approvals.status, terms: schema.approvals.terms })
    .from(schema.approvals)
    .where(and(eq(schema.approvals.id, approvalId), eq(schema.approvals.threadId, threadId)));
  const url = approval?.status === "approved" ? approval.terms.merchant_url : undefined;
  return url ? new URL(url).origin : null;
}
