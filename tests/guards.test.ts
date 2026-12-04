import { describe, expect, it } from "vitest";
import { sameOrigin } from "../src/agent/browser-tools.js";
import { isPrivateAddress } from "../src/lib/safe-fetch.js";

describe("vault origin check", () => {
  it("matches only the exact https origin (www-insensitive)", () => {
    expect(sameOrigin("https://shop.example", "https://www.shop.example")).toBe(true);
    expect(sameOrigin("https://shop.example", "https://evil-shop.example")).toBe(false);
    expect(sameOrigin("https://shop.example", "https://shop.example.evil.test")).toBe(false);
    expect(sameOrigin("https://shop.example", "https://login.shop.example")).toBe(false);
    expect(sameOrigin("https://shop.example", "http://shop.example")).toBe(false);
    expect(sameOrigin("https://shop.example", "https://shop.example:8443")).toBe(false);
  });
});

describe("SSRF guard", () => {
  it("flags internal addresses", () => {
    for (const ip of [
      "127.0.0.1", "10.1.2.3", "169.254.169.254", "172.20.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0",
      "::1", "::", "fd00::1", "fe80::1", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:7f00:0001", "::7f00:1",
      "64:ff9b::a9fe:a9fe", "2001:db8::1", "not-an-ip", "1::2::3",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});

import { parseSpendBinding, quoteMaxMicros } from "../src/lib/aisa.js";

describe("AISA spend binding", () => {
  const ok = { successful: true, data: { max_cost_micros_usd: 14000, may_exceed_estimate: false } };
  it("sums guaranteed maximums and refuses uncapped quotes", () => {
    expect(quoteMaxMicros({ results: [ok, ok] })).toBe(28000);
    expect(quoteMaxMicros({ results: [ok, { successful: true, data: { max_cost_micros_usd: 5, may_exceed_estimate: true } }] })).toBeNull();
    expect(quoteMaxMicros({ results: [{ successful: false }] })).toBeNull();
    expect(quoteMaxMicros({ results: [] })).toBeNull();
  });
  it("binds to the exact calls", () => {
    expect(parseSpendBinding("0123456789abcdef:28000", "0123456789abcdef")).toBe(28000);
    expect(parseSpendBinding("0123456789abcdef:28000", "fedcba9876543210")).toBeNull();
    expect(parseSpendBinding("junk")).toBeNull();
  });
});
