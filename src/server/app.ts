import { tasks } from "@trigger.dev/sdk";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { html, raw } from "hono/html";
import { db, schema } from "../db/index.js";
import { vaultKinds, type VaultKind } from "../db/schema.js";
import { verify } from "../lib/crypto.js";
import { linq } from "../lib/linq.js";
import { saveVaultItem } from "../lib/vault.js";
import type { inboundMessage } from "../trigger/inbound-message.js";

export const app = new Hono();

app.get("/", (c) => c.text("openinstinct on trigger.dev: ok"));

/** Linq inbound webhook (Standard Webhooks signature, LINQ_WEBHOOK_SECRET). */
app.post("/linq/webhook", async (c) => {
  const body = await c.req.text();
  let event;
  try {
    event = linq().webhooks.unwrap(body, { headers: Object.fromEntries(c.req.raw.headers) });
  } catch {
    return c.text("invalid signature", 401);
  }
  if (event.event_type !== "message.received" || !("data" in event)) return c.text("ignored");
  const data = event.data as {
    id: string;
    direction?: string;
    chat: { id: string };
    sender_handle?: { handle: string };
    parts?: { type: string; value?: string }[];
  };
  if (data.direction && data.direction !== "inbound") return c.text("ignored");
  const text = (data.parts ?? [])
    .filter((p) => p.type === "text" && p.value)
    .map((p) => p.value)
    .join("\n")
    .trim();
  const phone = data.sender_handle?.handle;
  if (!text || !phone) return c.text("ignored");

  await tasks.trigger<typeof inboundMessage>(
    "inbound-message",
    { eventId: event.event_id, chatId: data.chat.id, phone, text },
    // Linq retries deliveries; the event id makes the trigger idempotent.
    { idempotencyKey: `linq:${event.event_id}`, concurrencyKey: data.chat.id },
  );
  return c.text("ok");
});

/** Private worker images, served only with a signed, expiring token. */
app.get("/artifacts/:id", async (c) => {
  const claims = verify<{ id: string; userId: string }>(c.req.query("t") ?? "");
  const id = c.req.param("id");
  if (!claims || claims.id !== id) return c.text("not found", 404);
  const [artifact] = await db()
    .select()
    .from(schema.artifacts)
    .where(and(eq(schema.artifacts.id, id), eq(schema.artifacts.userId, claims.userId)));
  if (!artifact) return c.text("not found", 404);
  return c.body(new Uint8Array(artifact.data), 200, {
    "content-type": artifact.mimeType,
    "cache-control": "private, max-age=3600",
  });
});

type SetupClaims = { userId: string; kind: VaultKind; label?: string; origin?: string };

const fields: Record<VaultKind, [name: string, label: string, type?: string][]> = {
  login: [["identifier", "Email, phone, or username"], ["password", "Password", "password"]],
  payment: [
    ["name", "Name on card"],
    ["number", "Card number"],
    ["expMonth", "Exp. month (MM)"],
    ["expYear", "Exp. year (YYYY)"],
    ["cvc", "Security code", "password"],
    ["postalCode", "Billing ZIP"],
  ],
  address: [
    ["name", "Full name"],
    ["line1", "Address line 1"],
    ["line2", "Address line 2"],
    ["city", "City"],
    ["region", "State / region"],
    ["postalCode", "ZIP / postal code"],
    ["country", "Country"],
    ["phone", "Phone"],
  ],
  contact: [["givenName", "First name"], ["familyName", "Last name"], ["email", "Email"], ["phone", "Phone"]],
};

const page = (title: string, body: ReturnType<typeof html>) => html`<!doctype html>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="referrer" content="no-referrer" />
      <title>${title}</title>
      <style>
        body { font: 16px/1.5 -apple-system, system-ui, sans-serif; max-width: 28rem; margin: 2rem auto; padding: 0 1rem; color: #111; }
        label { display: block; margin: .75rem 0 .25rem; font-size: .9rem; color: #444; }
        input { width: 100%; box-sizing: border-box; padding: .6rem .7rem; font-size: 1rem; border: 1px solid #ccc; border-radius: 8px; }
        button { margin-top: 1.25rem; width: 100%; padding: .75rem; font-size: 1rem; border: 0; border-radius: 8px; background: #111; color: #fff; }
        .muted { color: #666; font-size: .85rem; }
      </style>
    </head>
    <body>${body}</body>
  </html>`;

app.get("/vault/new", (c) => {
  const t = c.req.query("t") ?? "";
  const claims = verify<SetupClaims>(t);
  if (!claims || !vaultKinds.includes(claims.kind)) {
    return c.html(page("Link expired", html`<p>This link expired. Ask OpenInstinct for a new one.</p>`), 410);
  }
  const inputs = fields[claims.kind].map(
    ([name, label, type]) =>
      html`<label for="${name}">${label}</label
        ><input id="${name}" name="${name}" type="${type ?? "text"}" autocomplete="off" />`,
  );
  return c.html(
    page(
      "Add to vault",
      html`<h1>Add ${claims.kind}</h1>
        ${claims.origin ? html`<p class="muted">For ${claims.origin}</p>` : ""}
        <form method="post">
          <input type="hidden" name="t" value="${t}" />
          <label for="label">Label</label><input id="label" name="label" value="${claims.label ?? ""}" required />
          ${raw(inputs.join(""))}
          <button type="submit">Save encrypted</button>
        </form>
        <p class="muted">Encrypted before storage. The assistant only ever sees the label, never these values.</p>`,
    ),
  );
});

app.post("/vault/new", async (c) => {
  const form = await c.req.parseBody();
  const claims = verify<SetupClaims>(String(form.t ?? ""));
  if (!claims) return c.html(page("Link expired", html`<p>This link expired.</p>`), 410);
  const payload: Record<string, string> = {};
  for (const [name] of fields[claims.kind]) {
    const value = form[name];
    if (typeof value === "string" && value.trim()) payload[name] = value;
  }
  try {
    await saveVaultItem(claims.userId, {
      kind: claims.kind,
      label: String(form.label ?? claims.label ?? claims.kind),
      origin: claims.origin,
      payload,
    });
  } catch {
    return c.html(page("Check the form", html`<p>Some fields look invalid. Go back and check them.</p>`), 400);
  }
  return c.html(page("Saved", html`<h1>Saved</h1><p>Head back to Messages and tell OpenInstinct to continue.</p>`));
});
