import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  AISA_API_KEY: z.string().optional(),
  COORDINATOR_MODEL: z.string().default("claude-sonnet-5-5"),
  BROWSER_MODEL: z.string().default("claude-sonnet-5-5"),
  KERNEL_API_KEY: z.string().optional(),
  LINQ_API_V3_API_KEY: z.string().optional(),
  LINQ_WEBHOOK_SECRET: z.string().optional(),
  SECRET_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, "base64").length === 32, "must be base64 of 32 bytes"),
  PUBLIC_URL: z.url(),
  ALLOWED_PHONE_NUMBERS: z.string().default(""),
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

/** Parsed lazily so importing a module never throws during trigger.dev indexing. */
export function env(): Env {
  cached ??= schema.parse(process.env);
  return cached;
}

export function requireEnv<K extends keyof Env>(key: K): NonNullable<Env[K]> {
  const value = env()[key];
  if (value === undefined || value === "") throw new Error(`${key} is not configured.`);
  return value as NonNullable<Env[K]>;
}

export function allowedPhones(): Set<string> {
  return new Set(
    env()
      .ALLOWED_PHONE_NUMBERS.split(",")
      .map((p) => p.trim())
      .filter(Boolean),
  );
}
