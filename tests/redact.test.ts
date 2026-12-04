import { describe, expect, it } from "vitest";
import { redact, type WorkerState } from "../src/agent/browser-tools.js";

describe("secret redaction", () => {
  it("scrubs injected values from worker output", () => {
    const state: WorkerState = {
      userId: "u",
      taskId: "t",
      browserSessionId: null,
      liveViewUrl: null,
      secrets: new Set(["s3cret!", "4242424242424242"]),
    };
    expect(redact(state, '{"result":"pw=s3cret! card 4242424242424242"}')).toBe(
      '{"result":"pw=[redacted] card [redacted]"}',
    );
  });
});
