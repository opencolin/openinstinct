import { logger, schemaTask, wait } from "@trigger.dev/sdk";
import { z } from "zod";
import { allowedPhones } from "../env.js";
import { clearHistory, setPending, upsertUserAndThread } from "../lib/conversation.js";
import { sendText } from "../lib/linq.js";
import { agentTurn } from "./agent-turn.js";

/**
 * Routes each inbound iMessage: if a turn in this thread is blocked on a
 * question/approval waitpoint, the message completes that token; otherwise it
 * starts a new coordinator turn.
 */
export const inboundMessage = schemaTask({
  id: "inbound-message",
  schema: z.object({
    eventId: z.string(),
    chatId: z.string(),
    phone: z.string(),
    text: z.string(),
  }),
  retry: { maxAttempts: 3 },
  run: async ({ chatId, phone, text }) => {
    if (!allowedPhones().has(phone)) {
      logger.warn("Ignoring message from a number not in ALLOWED_PHONE_NUMBERS", { chatId });
      return { routed: "ignored" };
    }
    const { user, thread } = await upsertUserAndThread(phone, chatId);

    if (text.trim().toLowerCase() === "/reset") {
      await clearHistory(thread.id);
      await sendText(thread.id, "fresh start. memory and vault are untouched.");
      return { routed: "reset" };
    }

    if (thread.pendingTokenId) {
      const token = await wait.retrieveToken(thread.pendingTokenId).catch(() => null);
      if (token?.status === "WAITING") {
        await wait.completeToken(thread.pendingTokenId, { text });
        return { routed: "answered", kind: thread.pendingKind };
      }
      await setPending(thread.id, null); // stale (timed out or run died)
    }

    const handle = await agentTurn.trigger(
      { threadId: thread.id, userId: user.id, mode: "message", text },
      { concurrencyKey: thread.id, tags: [`user:${user.id}`, `thread:${thread.id}`] },
    );
    return { routed: "turn", runId: handle.id };
  },
});
