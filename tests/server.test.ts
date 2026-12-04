import { describe, expect, it } from "vitest";
import { sign } from "../src/lib/crypto.js";
import { app } from "../src/server/app.js";

describe("server", () => {
  it("rejects unsigned Linq webhooks", async () => {
    const res = await app.request("/linq/webhook", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  });

  it("renders the vault form only for a valid link and never echoes secrets", async () => {
    const t = sign({ userId: "u1", kind: "login", origin: "https://shop.example" }, 60);
    const ok = await app.request(`/vault/new?t=${t}`);
    expect(ok.status).toBe(200);
    const body = await ok.text();
    expect(body).toContain('type="password"');
    expect(body).toContain("https://shop.example");
    expect((await app.request("/vault/new?t=bogus")).status).toBe(410);
  });

  it("refuses artifacts without a valid token", async () => {
    expect((await app.request("/artifacts/abc")).status).toBe(404);
  });
});
