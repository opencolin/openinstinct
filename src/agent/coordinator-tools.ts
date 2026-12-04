import { createHash } from "node:crypto";
import { runs, schedules } from "@trigger.dev/sdk";
import { tool } from "ai";
import { and, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/index.js";
import type { JobTiming } from "../db/schema.js";
import { env } from "../env.js";
import { aisaCall, parseSpendBinding, quoteMaxMicros, type AisaQuote } from "../lib/aisa.js";
import { newId, sign } from "../lib/crypto.js";
import { safeFetchText } from "../lib/safe-fetch.js";
import { sendText } from "../lib/linq.js";
import {
  forgetWorkstream,
  listWorkstreams,
  patchProfile,
  saveWorkstream,
} from "../lib/memory.js";
import { listVault } from "../lib/vault.js";
import { browserWorker } from "../trigger/browser-worker.js";
import { scheduledJob, scheduledOnce } from "../trigger/scheduled-job.js";
import { askAndWait } from "./waits.js";

export type TurnContext = {
  userId: string;
  threadId: string;
  /** Set once anything was delivered, so the turn knows whether to fall back. */
  delivered: { value: boolean };
};

const APPROVE = /^\s*(y|ya|yes|yep|yeah|yup|sure|ok|okay|approve(d)?|confirm(ed)?|go( ahead)?|do it|send it|buy it|👍|✅)\b/i;

export function artifactUrl(userId: string, id: string) {
  const t = sign({ id, userId }, 7 * 24 * 3600);
  return `${env().PUBLIC_URL.replace(/\/$/, "")}/artifacts/${id}?t=${t}`;
}

const timingSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("once"), at: z.iso.datetime({ offset: true }).describe("ISO time with offset") }),
  z.object({
    type: z.literal("cron"),
    cron: z.string().describe("5-field cron, e.g. '0 9 * * 1-5'"),
    timezone: z.string().describe("IANA timezone, e.g. America/Los_Angeles"),
  }),
]);

export function coordinatorTools(ctx: TurnContext) {
  const { userId, threadId } = ctx;

  return {
    send_message: tool({
      description:
        "Send one plain-text iMessage to the user. This is the only way the user sees anything. Optionally attach private worker images by id.",
      inputSchema: z.object({
        text: z.string().max(4000),
        imageIds: z.array(z.string()).max(4).optional(),
      }),
      execute: async ({ text, imageIds }) => {
        let mediaUrls: string[] = [];
        if (imageIds?.length) {
          const owned = await db()
            .select({ id: schema.artifacts.id })
            .from(schema.artifacts)
            .where(and(eq(schema.artifacts.userId, userId), inArray(schema.artifacts.id, imageIds)));
          mediaUrls = owned.map((a) => artifactUrl(userId, a.id));
        }
        await sendText(threadId, text, { mediaUrls });
        ctx.delivered.value = true;
        return "Delivered. Do not repeat it.";
      },
    }),

    ask_user: tool({
      description:
        "Send a question and durably wait (up to 24h) for the user's next message. Returns their reply. Call this tool alone, never in parallel.",
      inputSchema: z.object({ question: z.string().min(1).max(2000) }),
      execute: async ({ question }) => {
        ctx.delivered.value = true;
        const reply = await askAndWait(threadId, "question", question);
        return reply === null ? { timedOut: true } : { reply };
      },
    }),

    request_approval: tool({
      description:
        "Ask the user to approve an exact consequential action (purchase, sending a message, deleting) and durably wait for yes/no. Returns approvalId when approved; pass it to run_browser.",
      inputSchema: z.object({
        action: z.string().describe("e.g. 'buy', 'send email', 'cancel subscription'"),
        merchant: z.string(),
        merchant_url: z
          .url()
          .optional()
          .describe("checkout page URL for a browser purchase; card details only fill on this site"),
        binding: z.string().optional().describe("the spend_binding returned by aisa_run, when approving AISA spend"),
        item: z.string(),
        quantity: z.string().default("1"),
        option: z.string().default(""),
        total: z.string().describe("total including tax/shipping, e.g. '$43.18'"),
        notes: z.string().default(""),
      }),
      execute: async (terms) => {
        const id = newId();
        await db()
          .insert(schema.approvals)
          .values({ id, threadId, terms: terms as Record<string, string>, status: "pending" });
        const lines = [
          `ok to ${terms.action}?`,
          `${terms.merchant}: ${terms.quantity} × ${terms.item}${terms.option ? ` (${terms.option})` : ""}`,
          aisaMaxLine(terms.binding) ?? `total ${terms.total}`,
          terms.merchant_url ? `card can be used only on ${new URL(terms.merchant_url).origin}` : "",
          terms.notes,
          "reply yes to approve",
        ].filter(Boolean);
        ctx.delivered.value = true;
        const reply = await askAndWait(threadId, "approval", lines.join("\n"));
        const approved = reply !== null && APPROVE.test(reply);
        await db()
          .update(schema.approvals)
          .set({ status: reply === null ? "expired" : approved ? "approved" : "denied", reply })
          .where(eq(schema.approvals.id, id));
        return approved
          ? { approved: true, approvalId: id }
          : { approved: false, reply: reply ?? "(no reply within 24h)" };
      },
    }),

    run_browser: tool({
      description:
        "Run one bounded browser assignment in a real cloud browser and wait for the verified result. Pass taskId to continue the same worker/browser. Pass approvalId for an approved transaction.",
      inputSchema: z.object({
        message: z.string().min(1),
        taskId: z.string().optional(),
        approvalId: z.string().optional(),
      }),
      execute: async ({ message, taskId, approvalId }) => {
        let assignment = message;
        if (approvalId) {
          const [approval] = await db()
            .select()
            .from(schema.approvals)
            .where(and(eq(schema.approvals.id, approvalId), eq(schema.approvals.threadId, threadId)));
          if (approval?.status !== "approved") {
            return { status: "failure", message: "That approvalId is not approved. Ask with request_approval first." };
          }
          assignment += `\n\nAPPROVED TRANSACTION (user said yes to exactly these terms; total may be equal or lower):\n${JSON.stringify(approval.terms)}`;
        }
        const result = await browserWorker.triggerAndWait(
          { userId, taskId, message: assignment, approvalId, threadId },
          { tags: [`user:${userId}`] },
        );
        if (!result.ok) {
          return { status: "failure", message: `Browser worker crashed: ${String(result.error)}` };
        }
        return result.output;
      },
    }),

    aisa_search: tool({
      description:
        "Search AISA's live catalog of paid data APIs (web search and page extraction, news, finance, prediction markets, X/Instagram/TikTok, SEO, people and company data, flights) for tools that fit a task. Free. Pass the returned session_id to later AISA calls. Never invent tool names.",
      inputSchema: z.object({
        query: z.string().min(1).describe("the full goal in plain English"),
        known_fields: z.record(z.string(), z.unknown()).optional().describe("identifiers you already have, e.g. {handle: 'nasa'}"),
        session_id: z.string().optional(),
      }),
      execute: (input) => aisaCall("search", input),
    }),

    aisa_schema: tool({
      description:
        "Get exact argument schemas, read_only, side_effects and known_pitfalls for AISA tools before calling them. Free.",
      inputSchema: z.object({ tools: z.array(z.string()).min(1).max(20), session_id: z.string().optional() }),
      execute: (input) => aisaCall("batch_get_schema", input),
    }),

    aisa_run: tool({
      description:
        "Run AISA data calls. Quotes first (free); runs automatically only when AISA marks the quote auto_execute_eligible. Otherwise it returns the quote: get approval with request_approval (merchant 'AISA', total = quoted USD budget) and call again with approvalId. Only read-only tools unless the user asked for that exact action.",
      inputSchema: z.object({
        calls: z
          .array(z.object({ call_id: z.string(), tool: z.string(), arguments: z.record(z.string(), z.unknown()) }))
          .min(1)
          .max(20),
        session_id: z.string().optional(),
        approvalId: z.string().optional(),
      }),
      execute: async ({ calls, session_id, approvalId }) => {
        const quote = (await aisaCall("batch_quote", { calls, session_id })) as AisaQuote;
        const max = quoteMaxMicros(quote);
        const callHash = createHash("sha256").update(JSON.stringify(calls)).digest("hex").slice(0, 16);
        if (quote.auto_execute_eligible !== true) {
          if (max === null) {
            return {
              ran: false,
              reason:
                "These calls have no guaranteed maximum cost (or some failed to quote), so they can't be capped. Narrow them (e.g. set a limit) and try again.",
              quote,
            };
          }
          const found = approvalId
            ? await db()
                .select({ terms: schema.approvals.terms })
                .from(schema.approvals)
                .where(and(eq(schema.approvals.id, approvalId), eq(schema.approvals.threadId, threadId)))
            : [];
          const approvedMax = parseSpendBinding(found[0]?.terms.binding, callHash);
          // The approval must name these exact calls, cover the current maximum, and is consumed once.
          const consumed =
            approvalId && approvedMax !== null && max <= approvedMax
              ? await db()
                  .update(schema.approvals)
                  .set({ status: "consumed" })
                  .where(
                    and(
                      eq(schema.approvals.id, approvalId),
                      eq(schema.approvals.threadId, threadId),
                      eq(schema.approvals.status, "approved"),
                    ),
                  )
                  .returning({ id: schema.approvals.id })
              : [];
          if (consumed.length === 0) {
            return {
              ran: false,
              reason:
                "Above the auto-run limit. Ask with request_approval (merchant 'AISA', binding = spend_binding; the message shows the maximum), then rerun these exact calls with approvalId.",
              spend_binding: `${callHash}:${max}`,
              max_usd: max / 1e6,
              quote,
            };
          }
        }
        const result = await aisaCall("batch_use", { calls, session_id });
        return { ran: true, quote, result };
      },
    }),

    web_fetch: tool({
      description: "Fetch a public URL and return its readable text (truncated). Internal and private addresses are refused.",
      inputSchema: z.object({ url: z.url() }),
      execute: async ({ url }) => {
        try {
          const { status, text: html } = await safeFetchText(url);
          const text = html
            .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/&nbsp;/g, " ")
            .replace(/\s+/g, " ")
            .trim();
          return { status, text: text.slice(0, 15_000) };
        } catch (error) {
          return { error: error instanceof Error ? error.message : "Fetch failed." };
        }
      },
    }),

    update_profile: tool({
      description:
        "Save or correct reusable personal info the user stated (name, email, phone, addresses, sizes, preferences). null removes a field. Never credentials, card data, or codes.",
      inputSchema: z.object({ patch: z.record(z.string(), z.string().max(500).nullable()) }),
      execute: async ({ patch }) => ({ profile: await patchProfile(userId, patch) }),
    }),

    save_workstream: tool({
      description: "Create (omit id) or update (id + current revision) a durable workstream.",
      inputSchema: z.object({
        id: z.string().optional(),
        revision: z.number().int().optional(),
        title: z.string().min(1).max(200),
        status: z.enum(["active", "waiting", "done"]),
        body: z.string().max(4000).describe("goal, decisions, observations, next steps"),
      }),
      execute: (input) => saveWorkstream(userId, input),
    }),

    list_workstreams: tool({
      description: "List all non-forgotten workstreams (ids, titles, revisions).",
      inputSchema: z.object({}),
      execute: () => listWorkstreams(userId),
    }),

    forget_workstream: tool({
      description: "Forget a workstream when the user asks (keeps a tombstone).",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => {
        await forgetWorkstream(userId, id);
        return "Forgotten.";
      },
    }),

    list_vault: tool({
      description: "List saved vault items (safe metadata only: id, kind, label, origin, hint).",
      inputSchema: z.object({}),
      execute: () => listVault(userId),
    }),

    request_vault_setup: tool({
      description:
        "Create a secure one-hour link where the user adds a login, card, address, or contact to the encrypted vault. Send the returned url with send_message. Never put identifiers or secrets in this request.",
      inputSchema: z.object({
        kind: z.enum(["login", "payment", "address", "contact"]),
        label: z.string().max(120).optional(),
        origin: z.url().optional().describe("exact site origin for a login, e.g. https://www.ubereats.com"),
      }),
      execute: async ({ kind, label, origin }) => {
        const t = sign({ userId, kind, label, origin: origin ? new URL(origin).origin : undefined }, 3600);
        return { url: `${env().PUBLIC_URL.replace(/\/$/, "")}/vault/new?t=${t}` };
      },
    }),

    create_schedule: tool({
      description:
        "Create a one-time or recurring job in this conversation. prompt is the exact work to do later; it runs as a fresh turn.",
      inputSchema: z.object({ prompt: z.string().min(1).max(8000), timing: timingSchema }),
      execute: async ({ prompt, timing }) => {
        const id = newId();
        await db()
          .insert(schema.jobs)
          .values({ id, userId, threadId, prompt, timing, status: "active" });
        const triggerRef = await armJob(id, timing);
        await db().update(schema.jobs).set({ triggerRef }).where(eq(schema.jobs.id, id));
        return { id, timing, status: "active" };
      },
    }),

    list_schedules: tool({
      description: "List this conversation's jobs.",
      inputSchema: z.object({}),
      execute: () =>
        db()
          .select({ id: schema.jobs.id, prompt: schema.jobs.prompt, timing: schema.jobs.timing, status: schema.jobs.status })
          .from(schema.jobs)
          .where(and(eq(schema.jobs.threadId, threadId), ne(schema.jobs.status, "deleted"))),
    }),

    update_schedule: tool({
      description: "Pause, resume, delete, or change a job's prompt or timing.",
      inputSchema: z.object({
        id: z.string(),
        prompt: z.string().min(1).max(8000).optional(),
        timing: timingSchema.optional(),
        status: z.enum(["active", "paused", "deleted"]).optional(),
      }),
      execute: async ({ id, prompt, timing, status }) => {
        const [job] = await db()
          .select()
          .from(schema.jobs)
          .where(and(eq(schema.jobs.id, id), eq(schema.jobs.threadId, threadId)));
        if (!job || job.status === "deleted") return { error: "Schedule not found." };
        const nextTiming = timing ?? job.timing;
        const nextStatus = status ?? (job.status === "done" ? "done" : job.status);
        // Simplest correct approach: disarm, then re-arm if it should be live.
        await disarmJob(job.timing, job.triggerRef);
        const triggerRef = nextStatus === "active" ? await armJob(id, nextTiming) : null;
        await db()
          .update(schema.jobs)
          .set({ prompt: prompt ?? job.prompt, timing: nextTiming, status: nextStatus, triggerRef })
          .where(eq(schema.jobs.id, id));
        return { id, status: nextStatus, timing: nextTiming };
      },
    }),
  };
}

async function armJob(jobId: string, timing: JobTiming): Promise<string> {
  if (timing.type === "once") {
    const handle = await scheduledOnce.trigger(
      { jobId },
      { delay: new Date(timing.at), idempotencyKey: `job:${jobId}:${timing.at}` },
    );
    return handle.id;
  }
  const schedule = await schedules.create({
    task: scheduledJob.id,
    cron: timing.cron,
    timezone: timing.timezone,
    externalId: jobId,
    deduplicationKey: `job:${jobId}:${timing.cron}:${timing.timezone}`,
  });
  return schedule.id;
}

async function disarmJob(timing: JobTiming, triggerRef: string | null) {
  if (!triggerRef) return;
  try {
    if (timing.type === "once") await runs.cancel(triggerRef);
    else await schedules.del(triggerRef);
  } catch {
    // Already fired, cancelled, or deleted.
  }
}

/** For AISA spend, the approval shows the server-quoted maximum, not model-written text. */
function aisaMaxLine(binding: string | undefined): string | null {
  const max = parseSpendBinding(binding);
  return max === null ? null : `up to $${(max / 1e6).toFixed(2)} (AISA quoted maximum)`;
}
