import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/index.js";
import type { VaultKind } from "../db/schema.js";
import { decrypt, encrypt, newId } from "./crypto.js";

const s = (max = 300) => z.string().trim().max(max);
const opt = (max = 300) => s(max).optional().transform((v) => (v ? v : undefined));

export const vaultPayloadSchemas = {
  login: z.object({
    identifier: s().min(1),
    password: z.string().min(1).max(2000),
  }),
  payment: z.object({
    name: s().min(1),
    number: z.string().transform((v) => v.replace(/\D/g, "")).pipe(z.string().min(12).max(19)),
    expMonth: z.string().regex(/^(0?[1-9]|1[0-2])$/),
    expYear: z.string().regex(/^(\d{2}|\d{4})$/),
    cvc: z.string().regex(/^\d{3,4}$/),
    postalCode: opt(20),
  }),
  address: z.object({
    name: s().min(1),
    line1: s().min(1),
    line2: opt(),
    city: s().min(1),
    region: s().min(1),
    postalCode: s(20).min(1),
    country: s(60).default("US"),
    phone: opt(40),
  }),
  contact: z.object({
    givenName: s().min(1),
    familyName: opt(),
    email: opt(),
    phone: opt(40),
  }),
} satisfies Record<VaultKind, z.ZodType>;

export type VaultPayload<K extends VaultKind> = z.infer<(typeof vaultPayloadSchemas)[K]>;

const aad = (userId: string, id: string) => `${userId}:${id}`;

/** Non-secret summary safe to show the model and the user. */
function hintFor(kind: VaultKind, payload: Record<string, string | undefined>): string {
  switch (kind) {
    case "login":
      return maskIdentifier(payload.identifier ?? "");
    case "payment":
      return `card ending ${String(payload.number).slice(-4)}`;
    case "address":
      return `${payload.city ?? ""}, ${payload.region ?? ""}`;
    case "contact":
      return payload.givenName ?? "";
  }
}

function maskIdentifier(value: string) {
  const at = value.indexOf("@");
  if (at > 1) return `${value[0]}***${value.slice(at)}`;
  return value.length > 4 ? `***${value.slice(-4)}` : "***";
}

export async function saveVaultItem(
  userId: string,
  input: { kind: VaultKind; label: string; origin?: string; payload: unknown },
) {
  const payload = vaultPayloadSchemas[input.kind].parse(input.payload) as Record<string, string | undefined>;
  let origin: string | undefined;
  if (input.kind === "login") {
    if (!input.origin) throw new Error("A login needs the website origin.");
    origin = new URL(input.origin).origin;
  }
  const id = newId();
  await db()
    .insert(schema.vaultItems)
    .values({
      id,
      userId,
      kind: input.kind,
      label: input.label.slice(0, 120),
      origin,
      hint: hintFor(input.kind, payload),
      ciphertext: encrypt(JSON.stringify(payload), aad(userId, id)),
    });
  return id;
}

export async function listVault(userId: string) {
  const rows = await db()
    .select({
      id: schema.vaultItems.id,
      kind: schema.vaultItems.kind,
      label: schema.vaultItems.label,
      origin: schema.vaultItems.origin,
      hint: schema.vaultItems.hint,
    })
    .from(schema.vaultItems)
    .where(eq(schema.vaultItems.userId, userId))
    .orderBy(desc(schema.vaultItems.updatedAt));
  return rows;
}

/** Decrypts a vault item. Callers must never hand the result to a model. */
export async function readVaultSecret(userId: string, id: string) {
  const [row] = await db()
    .select()
    .from(schema.vaultItems)
    .where(and(eq(schema.vaultItems.userId, userId), eq(schema.vaultItems.id, id)));
  if (!row) return null;
  const payload = JSON.parse(decrypt(row.ciphertext, aad(userId, id))) as Record<string, string | undefined>;
  return { kind: row.kind, origin: row.origin, payload };
}

export async function deleteVaultItem(userId: string, id: string) {
  await db()
    .delete(schema.vaultItems)
    .where(and(eq(schema.vaultItems.userId, userId), eq(schema.vaultItems.id, id)));
}

/**
 * Maps a decrypted payload to autofill tokens understood by AUTOFILL_SCRIPT.
 * Tokens follow the HTML autocomplete vocabulary.
 */
export function autofillValues(kind: VaultKind, p: Record<string, string | undefined>) {
  const v: Record<string, string> = {};
  const set = (k: string, value: string | undefined) => {
    if (value) v[k] = value;
  };
  switch (kind) {
    case "login":
      set("username", p.identifier);
      set("current-password", p.password);
      break;
    case "payment": {
      const month = (p.expMonth ?? "").padStart(2, "0");
      const year4 = (p.expYear ?? "").length === 2 ? `20${p.expYear}` : (p.expYear ?? "");
      set("cc-name", p.name);
      set("cc-number", p.number);
      set("cc-exp-month", month);
      set("cc-exp-year", year4);
      set("cc-exp", `${month}/${year4.slice(-2)}`);
      set("cc-csc", p.cvc);
      set("postal-code", p.postalCode);
      break;
    }
    case "address":
      set("name", p.name);
      set("address-line1", p.line1);
      set("address-line2", p.line2);
      set("address-level2", p.city);
      set("address-level1", p.region);
      set("postal-code", p.postalCode);
      set("country", p.country);
      set("tel", p.phone);
      break;
    case "contact":
      set("given-name", p.givenName);
      set("family-name", p.familyName);
      set("name", [p.givenName, p.familyName].filter(Boolean).join(" "));
      set("email", p.email);
      set("tel", p.phone);
      break;
  }
  return v;
}

/**
 * Runs inside each frame via page.evaluate / frame.evaluate.
 * Fills inputs matching autofill tokens, tags them with data-oi-vault so
 * screenshots can mask them, and returns only counts (never values).
 */
export const AUTOFILL_FN = `(values) => {
  const patterns = {
    "username": /user(name)?|login|email|e-mail|identifier|account/i,
    "current-password": /pass(word)?|pwd/i,
    "cc-name": /(card.?holder|name.?on.?card|cc-?name|ccname)/i,
    "cc-number": /(card.?number|cc-?num|ccnum|cardnum|pan\\b|credit.?card)/i,
    "cc-exp-month": /(exp.*month|cc-?exp-?month|ccmonth|\\bmm\\b)/i,
    "cc-exp-year": /(exp.*year|cc-?exp-?year|ccyear|\\byy(yy)?\\b)/i,
    "cc-exp": /(expir|cc-?exp\\b|mm.?\\/.?yy|exp.?date)/i,
    "cc-csc": /(cvc|cvv|csc|security.?code|card.?code)/i,
    "given-name": /(first.?name|given.?name|fname)/i,
    "family-name": /(last.?name|family.?name|surname|lname)/i,
    "name": /(full.?name|^name$|your.?name|recipient)/i,
    "email": /e-?mail/i,
    "tel": /(phone|tel|mobile)/i,
    "address-line1": /(address.?(line)?.?1|street|addr1|^address$)/i,
    "address-line2": /(address.?(line)?.?2|apt|suite|unit|addr2)/i,
    "address-level2": /(city|town|locality)/i,
    "address-level1": /(state|province|region|county)/i,
    "postal-code": /(zip|postal|postcode)/i,
    "country": /country/i,
  };
  const describe = (el) => {
    const label = el.labels && el.labels[0] ? el.labels[0].textContent : "";
    return [el.getAttribute("autocomplete"), el.name, el.id, el.placeholder,
      el.getAttribute("aria-label"), el.getAttribute("data-testid"), label].filter(Boolean).join(" ");
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none" && !el.disabled && !el.readOnly;
  };
  const setValue = (el, value) => {
    el.focus();
    if (el.tagName === "SELECT") {
      const opt = Array.from(el.options).find((o) =>
        o.value.toLowerCase() === value.toLowerCase() || o.textContent.trim().toLowerCase() === value.toLowerCase() ||
        (value.length <= 2 && o.value.replace(/^0/, "") === value.replace(/^0/, "")) ||
        (value.length === 4 && (o.value === value.slice(2) || o.textContent.trim() === value.slice(2))));
      if (!opt) return false;
      el.value = opt.value;
    } else {
      const proto = Object.getPrototypeOf(el);
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter ? setter.call(el, value) : (el.value = value);
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true }));
    el.setAttribute("data-oi-vault", "1");
    return true;
  };
  const root = (document.activeElement && document.activeElement.form) || document;
  const fields = Array.from(root.querySelectorAll("input, select")).filter((el) =>
    visible(el) && !["hidden", "submit", "button", "checkbox", "radio", "file"].includes(el.type));
  const used = new Set();
  let filled = 0;
  const order = ["current-password", "cc-number", "cc-csc", "cc-exp-month", "cc-exp-year", "cc-exp", "cc-name",
    "email", "given-name", "family-name", "username", "address-line1", "address-line2", "address-level2",
    "address-level1", "postal-code", "country", "tel", "name"];
  for (const token of order) {
    const value = values[token];
    if (!value) continue;
    let match = fields.find((el) => !used.has(el) && (el.getAttribute("autocomplete") || "").split(/\\s+/).includes(token));
    if (!match && token === "current-password") match = fields.find((el) => !used.has(el) && el.type === "password");
    if (!match && token === "email") match = fields.find((el) => !used.has(el) && el.type === "email");
    if (!match && token === "tel") match = fields.find((el) => !used.has(el) && el.type === "tel");
    if (!match) match = fields.find((el) => !used.has(el) && el.type !== "password" && patterns[token].test(describe(el)));
    if (match && setValue(match, value)) { used.add(match); filled++; }
  }
  return filled;
}`;
