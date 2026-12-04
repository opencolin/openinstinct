import { defineConfig } from "@trigger.dev/sdk";

export default defineConfig({
  // Set TRIGGER_PROJECT_REF in .env (kept out of git).
  project: process.env.TRIGGER_PROJECT_REF ?? "proj_your_project_ref",
  runtime: "node",
  dirs: ["./src/trigger"],
  // Browser work and approval waits can be long; waiting time does not count.
  maxDuration: 3600,
  logLevel: "info",
  retries: {
    enabledInDev: false,
    default: {
      maxAttempts: 3,
      minTimeoutInMs: 1000,
      maxTimeoutInMs: 10000,
      factor: 2,
      randomize: true,
    },
  },
});
