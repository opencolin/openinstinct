import { LinqAPIV3 } from "@linqapp/sdk";
import { logger, metadata } from "@trigger.dev/sdk";
import { requireEnv } from "../env.js";

let client: LinqAPIV3 | undefined;

export function linq(): LinqAPIV3 {
  client ??= new LinqAPIV3({
    apiKey: requireEnv("LINQ_API_V3_API_KEY"),
    webhookSecret: process.env.LINQ_WEBHOOK_SECRET ?? null,
  });
  return client;
}

/** Send plain text plus optional media URLs into an iMessage chat. */
export async function sendText(
  chatId: string,
  text: string,
  opts: { mediaUrls?: string[]; idempotencyKey?: string } = {},
) {
  const parts = [
    ...(text ? [{ type: "text" as const, value: text }] : []),
    ...(opts.mediaUrls ?? []).map((url) => ({ type: "media" as const, url })),
  ];
  if (parts.length === 0) return;
  if (isTestThread(chatId)) {
    // Test channel: no iMessage; the reply is recorded on the trigger.dev run.
    logger.info("outbound (test thread)", { chatId, text, mediaUrls: opts.mediaUrls ?? [] });
    metadata.append("outbound", { text, mediaUrls: opts.mediaUrls ?? [] });
    return;
  }
  await linq().chats.messages.send(chatId, {
    message: { parts, idempotency_key: opts.idempotencyKey },
  });
}

/** Threads named "test:*" never touch Linq; used to exercise turns before a line exists. */
export const isTestThread = (chatId: string) => chatId.startsWith("test:");

export async function typing(chatId: string, on: boolean) {
  if (isTestThread(chatId)) return;
  try {
    await (on ? linq().chats.typing.start(chatId) : linq().chats.typing.stop(chatId));
  } catch {
    // Typing indicators are cosmetic.
  }
}
