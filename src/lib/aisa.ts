import { createMCPClient } from "@ai-sdk/mcp";
import { requireEnv } from "../env.js";

type MCP = Awaited<ReturnType<typeof createMCPClient>>;
let client: Promise<MCP> | undefined;

/** AISA's remote MCP server (data APIs: search, finance, social, SEO, people/company data…). */
function mcp(): Promise<MCP> {
  client ??= createMCPClient({
    name: "openinstinct",
    transport: {
      type: "http",
      url: "https://mcp.aisa.one/mcp",
      headers: { Authorization: `Bearer ${requireEnv("AISA_API_KEY")}` },
    },
  }).catch((error: unknown) => {
    client = undefined;
    throw error;
  });
  return client;
}

/** Call an AISA MCP tool and return its parsed JSON (or raw text) payload. */
export async function aisaCall(name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await (await mcp()).callTool({ name, arguments: args });
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .flatMap((part) =>
      part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part
        ? [String(part.text)]
        : [],
    )
    .join("\n");
  if (result.isError) throw new Error(`AISA ${name} failed: ${text.slice(0, 1000)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export type AisaCallSpec = { call_id: string; tool: string; arguments: Record<string, unknown> };

export type AisaQuote = {
  auto_execute_eligible?: boolean;
  auto_execute_threshold_micros_usd?: number;
  results?: unknown[];
  [key: string]: unknown;
};

type QuoteResult = {
  successful?: boolean;
  data?: { max_cost_micros_usd?: number; may_exceed_estimate?: boolean };
};

/** Sum of per-call guaranteed maximums, or null if any call is uncapped or failed to quote. */
export function quoteMaxMicros(quote: AisaQuote): number | null {
  const results = (quote.results ?? []) as QuoteResult[];
  if (results.length === 0) return null;
  let total = 0;
  for (const r of results) {
    const max = r.data?.max_cost_micros_usd;
    if (!r.successful || typeof max !== "number" || r.data?.may_exceed_estimate) return null;
    total += max;
  }
  return total;
}

/** A spend binding is "<callHash>:<maxMicros>". Returns the max if it parses (and matches callHash when given). */
export function parseSpendBinding(binding: string | undefined, callHash?: string): number | null {
  const m = /^([0-9a-f]{16}):(\d+)$/.exec(binding ?? "");
  if (!m || (callHash && m[1] !== callHash)) return null;
  return Number(m[2]);
}

export async function closeAisa() {
  if (!client) return;
  const c = await client.catch(() => undefined);
  client = undefined;
  await c?.close();
}
