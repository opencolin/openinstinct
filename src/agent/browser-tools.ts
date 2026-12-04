import { tool } from "ai";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/index.js";
import { newId } from "../lib/crypto.js";
import { deleteBrowser, ensureProfile, kernel, playwright, screenshotPng } from "../lib/kernel.js";
import { readProfile } from "../lib/memory.js";
import { AUTOFILL_FN, autofillValues, listVault, readVaultSecret } from "../lib/vault.js";

export type WorkerState = {
  userId: string;
  taskId: string;
  browserSessionId: string | null;
  liveViewUrl: string | null;
  /** Secret values injected during this run; scrubbed from every tool output. */
  secrets: Set<string>;
  /** Origin of the approved checkout, if this run carries an approved purchase. */
  paymentSite?: string | null;
  /** The purchase approval this run carries; consumed on the first card fill. */
  paymentApproval?: { id: string; threadId: string; consumed: boolean } | null;
  finish?: { status: "success" | "failure"; message: string; keep_browser: boolean; image_ids: string[] };
};

/** Replace any injected secret value that leaks into tool output. */
export function redact(state: WorkerState, value: string): string {
  let out = value;
  for (const secret of state.secrets) {
    if (secret.length >= 3) out = out.split(secret).join("[redacted]");
  }
  return out;
}

const MASK_VAULT_FIELDS = `
  let failed = 0;
  for (const frame of page.frames()) {
    try {
      await frame.evaluate(() => {
        if (document.getElementById("oi-vault-mask")) return;
        const style = document.createElement("style");
        style.id = "oi-vault-mask";
        style.textContent = "[data-oi-vault]{color:transparent!important;-webkit-text-security:disc!important;text-shadow:none!important;caret-color:transparent!important}";
        (document.head || document.documentElement).appendChild(style);
      });
    } catch {
      // A frame we can't style might show filled values; only fatal if it has any.
      try {
        if (await frame.locator("[data-oi-vault]").count()) failed++;
      } catch {
        failed++;
      }
    }
  }
  return failed;`;

async function persist(state: WorkerState) {
  await db()
    .update(schema.browserTasks)
    .set({ browserSessionId: state.browserSessionId, liveViewUrl: state.liveViewUrl, updatedAt: new Date() })
    .where(eq(schema.browserTasks.id, state.taskId));
}

function requireSession(state: WorkerState): string {
  if (!state.browserSessionId) throw new Error("No browser yet. Call open_browser first.");
  return state.browserSessionId;
}

/** Fails closed: no screenshot unless every frame holding vault values was masked. */
async function maskedScreenshot(state: WorkerState, sessionId: string) {
  const response = await playwright(sessionId, MASK_VAULT_FIELDS, 15);
  if (!response.success || response.result !== 0) {
    if (state.secrets.size > 0) throw new Error("Could not mask filled vault fields; screenshot refused.");
  }
  return screenshotPng(sessionId);
}

export function browserTools(state: WorkerState) {
  return {
    open_browser: tool({
      description:
        "Open (or reuse) this task's cloud browser on the user's persistent profile. save_login: true replaces the browser with one that saves cookies/logins back to the profile; use it right before signing in.",
      inputSchema: z.object({
        start_url: z.url().optional(),
        save_login: z.boolean().default(false),
      }),
      execute: async ({ start_url, save_login }) => {
        if (state.browserSessionId && !save_login) {
          try {
            const existing = await kernel().browsers.retrieve(state.browserSessionId);
            if (!existing.deleted_at) {
              if (start_url) await playwright(state.browserSessionId, `await page.goto(${JSON.stringify(start_url)});`);
              return { session: "reused", live_view_url: state.liveViewUrl };
            }
          } catch {
            // Fall through to create a fresh browser.
          }
        }
        let url = start_url;
        if (state.browserSessionId) {
          if (!url) {
            const current = await playwright(state.browserSessionId, "return page.url();").catch(() => null);
            url = typeof current?.result === "string" ? current.result : undefined;
          }
          await deleteBrowser(state.browserSessionId);
        }
        const profile = await ensureProfile(state.userId);
        const browser = await kernel().browsers.create({
          profile: { id: profile.id, save_changes: save_login },
          start_url: url,
          stealth: true,
          timeout_seconds: 1800,
        });
        state.browserSessionId = browser.session_id;
        state.liveViewUrl = browser.browser_live_view_url ?? null;
        await persist(state);
        return { session: "created", saves_login: save_login, live_view_url: state.liveViewUrl };
      },
    }),

    playwright: tool({
      description:
        "Run a Playwright program against the browser. `page`, `context`, `browser` are in scope; `return` a small JSON-able result. Never return full HTML.",
      inputSchema: z.object({
        code: z.string().min(1),
        timeout_sec: z.number().int().min(5).max(300).default(60),
      }),
      execute: async ({ code, timeout_sec }) => {
        const response = await playwright(requireSession(state), code, timeout_sec);
        const payload = JSON.stringify({
          success: response.success,
          result: response.result,
          error: response.error,
          stdout: response.stdout?.slice(-2000),
        });
        return redact(state, payload.length > 12_000 ? `${payload.slice(0, 12_000)}…(truncated)` : payload);
      },
    }),

    screenshot: tool({
      description: "Look at the current page (for you only; never delivered to the user).",
      inputSchema: z.object({}),
      execute: async () => ({ png: (await maskedScreenshot(state, requireSession(state))).toString("base64") }),
      toModelOutput: ({ output }) => ({
        type: "content",
        value: [{ type: "file", mediaType: "image/png", data: { type: "data", data: output.png } }],
      }),
    }),

    capture_image: tool({
      description: "Save the current page as a private image artifact the coordinator can send. Returns its id.",
      inputSchema: z.object({ label: z.string().min(1).max(120) }),
      execute: async ({ label }) => {
        const png = await maskedScreenshot(state, requireSession(state));
        const id = newId();
        await db().insert(schema.artifacts).values({ id, userId: state.userId, mimeType: "image/png", label, data: png });
        return { id, label };
      },
    }),

    list_vault: tool({
      description: "List the user's saved vault items (opaque ids and safe metadata).",
      inputSchema: z.object({}),
      execute: () => listVault(state.userId),
    }),

    fill_from_vault: tool({
      description:
        "Fill the focused form with a vault item by id. Click a field in the intended form first. Logins only fill on their saved origin. Returns only a count.",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => {
        const sessionId = requireSession(state);
        const item = await readVaultSecret(state.userId, id);
        if (!item) return { error: "Vault item not found." };
        const pageUrl = await playwright(sessionId, "return page.url();");
        const origin = typeof pageUrl.result === "string" ? new URL(pageUrl.result).origin : "";
        if (item.kind === "login" && (!item.origin || !sameOrigin(item.origin, origin))) {
          return { error: `This login is saved for ${item.origin ?? "no site"}, but the page is ${origin}. Refusing to fill.` };
        }
        if (item.kind === "payment") {
          if (!state.paymentSite) {
            return { error: "Cards only fill for an approved purchase. Return the checkout URL and total so the coordinator can get approval (with merchant_url)." };
          }
          if (!sameOrigin(state.paymentSite, origin)) {
            return { error: `The approved checkout is ${state.paymentSite}, but the page is ${origin}. Refusing to fill; return this checkout URL for re-approval.` };
          }
          const approval = state.paymentApproval;
          if (!approval) return { error: "No purchase approval on this run." };
          if (!approval.consumed) {
            const consumed = await db()
              .update(schema.approvals)
              .set({ status: "consumed" })
              .where(
                and(
                  eq(schema.approvals.id, approval.id),
                  eq(schema.approvals.threadId, approval.threadId),
                  eq(schema.approvals.status, "approved"),
                ),
              )
              .returning({ id: schema.approvals.id });
            if (consumed.length === 0) {
              return { error: "That purchase approval was already used. Ask the coordinator for a new approval." };
            }
            approval.consumed = true; // retries within this run may refill the same checkout
          }
        }
        const values = autofillValues(item.kind, item.payload);
        for (const value of Object.values(values)) if (value.length >= 3) state.secrets.add(value);
        const frameScope =
          item.kind === "login"
            ? "[page.mainFrame()]"
            : item.kind === "payment"
              ? `page.frames().filter((f) => { try { const u = new URL(f.url()); return u.origin === new URL(page.url()).origin || (u.protocol === "https:" && ${JSON.stringify(PCI_FRAME_HOSTS)}.some((h) => u.hostname === h || u.hostname.endsWith("." + h))); } catch { return false; } })`
              : "page.frames().filter((f) => { try { return new URL(f.url()).origin === new URL(page.url()).origin; } catch { return false; } })";
        const response = await playwright(
          sessionId,
          `const values = ${JSON.stringify(values)};
           let filled = 0;
           for (const frame of ${frameScope}) {
             try { filled += await frame.evaluate(${AUTOFILL_FN}, values); } catch {}
           }
           return filled;`,
          30,
        );
        const filled = typeof response.result === "number" ? response.result : 0;
        return filled > 0
          ? { success: true, kind: item.kind, filledFields: filled, origin }
          : { success: false, kind: item.kind, error: "No matching fields. Click a field inside the exact form and retry once." };
      },
    }),

    personal_info: tool({
      description: "Read the user's non-secret personal info (name, email, phone, addresses, preferences).",
      inputSchema: z.object({}),
      execute: () => readProfile(state.userId),
    }),

    finish: tool({
      description: "Finish this assignment. Call exactly once, last.",
      inputSchema: z.object({
        status: z.enum(["success", "failure"]),
        message: z.string().min(1),
        keep_browser: z.boolean().default(false),
        image_ids: z.array(z.string()).max(4).default([]),
      }),
      execute: async (input) => {
        state.finish = { ...input, message: redact(state, input.message) };
        return "Done.";
      },
    }),
  };
}

/** Hosted card-field providers whose iframes may receive card data (besides the checkout page itself). */
export const PCI_FRAME_HOSTS = [
  "js.stripe.com",
  "braintreegateway.com",
  "braintree-api.com",
  "paypal.com",
  "paypalobjects.com",
  "checkout.pci.shopifyinc.com",
  "shopifycs.com",
  "adyen.com",
  "squarecdn.com",
  "squareup.com",
  "checkout.com",
  "authorize.net",
  "recurly.com",
  "spreedly.com",
  "cybersource.com",
];

/** Exact origin match over https, treating "www." as the same host. */
export function sameOrigin(a: string, b: string) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.protocol !== "https:" || ub.protocol !== "https:" || ua.port !== ub.port) return false;
    const host = (u: URL) => u.hostname.toLowerCase().replace(/^www\./, "");
    return host(ua) === host(ub);
  } catch {
    return false;
  }
}
