import { schemaTask } from "@trigger.dev/sdk";
import { z } from "zod";
import { inboundMessage } from "./inbound-message.js";

/**
 * Talk to the assistant without Linq. Sends `text` as if it arrived from
 * `phone` on thread "test:<phone>". Replies are logged on the agent-turn run
 * (metadata.outbound). If a turn is waiting on a question/approval, this answers it.
 */
export const testChat = schemaTask({
  id: "test-chat",
  schema: z.object({ phone: z.string(), text: z.string().min(1) }),
  run: async ({ phone, text }) => {
    const result = await inboundMessage.triggerAndWait({
      eventId: `test-${Date.now()}`,
      chatId: `test:${phone}`,
      phone,
      text,
    });
    return result.ok ? result.output : { error: String(result.error) };
  },
});
