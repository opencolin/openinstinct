import { describe, expect, it } from "vitest";
import { decrypt, encrypt, sign, verify } from "../src/lib/crypto.js";

describe("vault encryption", () => {
  it("round-trips and binds ciphertext to its owner", () => {
    const c = encrypt("hunter2", "user-a:item-1");
    expect(c).not.toContain("hunter2");
    expect(decrypt(c, "user-a:item-1")).toBe("hunter2");
    expect(() => decrypt(c, "user-b:item-1")).toThrow();
  });
});

describe("signed links", () => {
  it("verifies, rejects tampering, and expires", () => {
    const t = sign({ userId: "u1", kind: "login" }, 60);
    expect(verify<{ userId: string }>(t)?.userId).toBe("u1");
    const [body, mac] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ userId: "u2", exp: 9e9 })).toString("base64url");
    expect(verify(`${forged}.${mac}`)).toBeNull();
    expect(verify(`${body}.x${mac}`)).toBeNull();
    expect(verify(sign({ userId: "u1" }, -1))).toBeNull();
  });
});
