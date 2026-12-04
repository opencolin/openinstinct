import { createAnthropic } from "@ai-sdk/anthropic";
import { env, requireEnv } from "../env.js";

let provider: ReturnType<typeof createAnthropic> | undefined;

/**
 * All LLM calls go through AISA's Anthropic-compatible endpoint
 * (POST https://api.aisa.one/v1/messages, x-api-key auth). Model IDs come
 * from AISA's catalog (GET /v1/models), e.g. "claude-sonnet-5-5".
 */
function aisa() {
  provider ??= createAnthropic({
    baseURL: "https://api.aisa.one/v1",
    apiKey: requireEnv("AISA_API_KEY"),
  });
  return provider;
}

export const coordinatorModel = () => aisa()(env().COORDINATOR_MODEL);
export const browserModel = () => aisa()(env().BROWSER_MODEL);
