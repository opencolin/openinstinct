import { createHash } from "node:crypto";
import Kernel, { ConflictError, NotFoundError } from "@onkernel/sdk";
import { requireEnv } from "../env.js";

let client: Kernel | undefined;

export function kernel(): Kernel {
  client ??= new Kernel({ apiKey: requireEnv("KERNEL_API_KEY") });
  return client;
}

/** One persistent Kernel profile per user keeps cookies/logins between tasks. */
export async function ensureProfile(userId: string) {
  const name = `openinstinct-${createHash("sha256").update(`profile\0${userId}`).digest("hex").slice(0, 40)}`;
  try {
    return await kernel().profiles.retrieve(name);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
  }
  try {
    return await kernel().profiles.create({ name });
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
    return kernel().profiles.retrieve(name);
  }
}

/** Run Playwright code in the Kernel browser. `page`, `context`, `browser` are in scope. */
export async function playwright(sessionId: string, code: string, timeoutSec = 60) {
  return kernel().browsers.playwright.execute(sessionId, { code, timeout_sec: timeoutSec });
}

export async function screenshotPng(sessionId: string): Promise<Buffer> {
  const response = await kernel().browsers.computer.captureScreenshot(sessionId);
  return Buffer.from(await response.arrayBuffer());
}

export async function deleteBrowser(sessionId: string) {
  await kernel()
    .browsers.deleteByID(sessionId)
    .catch((error: unknown) => {
      if (!(error instanceof NotFoundError)) throw error;
    });
}
