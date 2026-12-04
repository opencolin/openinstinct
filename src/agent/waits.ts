import { wait } from "@trigger.dev/sdk";
import { setPending } from "../lib/conversation.js";
import { sendText } from "../lib/linq.js";

export type Reply = { text: string };

/**
 * Durable "ask and wait": registers a trigger.dev waitpoint token on the thread
 * BEFORE sending the prompt, so a fast reply can't race past it. The inbound
 * task completes the token with the user's next message. The run is
 * checkpointed while it waits, so no compute is billed.
 */
export async function askAndWait(
  threadId: string,
  kind: "question" | "approval",
  prompt: string,
  timeout = "24h",
): Promise<string | null> {
  const token = await wait.createToken({ timeout, tags: [`thread:${threadId}`, `kind:${kind}`] });
  await setPending(threadId, { tokenId: token.id, kind });
  try {
    await sendText(threadId, prompt);
    const result = await wait.forToken<Reply>(token);
    return result.ok ? result.output.text : null;
  } finally {
    await setPending(threadId, null);
  }
}
