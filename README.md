# OpenInstinct on trigger.dev

A rebuild of [OpenInstinct](https://openinstinct.sh) ([Merit-Systems/OpenInstinct](https://github.com/Merit-Systems/OpenInstinct), MIT) with [trigger.dev](https://trigger.dev) as the durable runtime, in place of Eve and Vercel cron.

You text it over iMessage (Linq). It runs chores on real websites in a Kernel cloud browser, and it asks you before buying anything. Logins and cards live in an encrypted vault, and the model never sees them.

## How it maps

| OpenInstinct (Eve + Vercel) | This repo (trigger.dev) |
| --- | --- |
| Eve root coordinator agent | `agent-turn` task: AI SDK `generateText` loop with tools ([src/trigger/agent-turn.ts](src/trigger/agent-turn.ts)) |
| `browser-agent` subagent + resumable `run_browser` workflow tool | `browser-worker` task, called with `triggerAndWait`; `taskId` resumes the same transcript and Kernel browser ([src/trigger/browser-worker.ts](src/trigger/browser-worker.ts)) |
| Eve `ask_question` / approval interactions | trigger.dev **waitpoint tokens**: the run is checkpointed while it waits up to 24h, and your next text completes the token ([src/agent/waits.ts](src/agent/waits.ts)) |
| Linq channel `/eve/v1/linq` | Hono `POST /linq/webhook` → `inbound-message` task (idempotent on Linq `event_id`) |
| Per-minute Vercel cron + job/lease tables | One **imperative trigger.dev schedule** per recurring job (`externalId` = job id); one-time jobs are delayed runs |
| Per-session concurrency | `agent-turns` queue, `concurrencyLimit: 1` + `concurrencyKey: threadId` (turns run one at a time per conversation, conversations run in parallel) |
| Vercel AI Gateway models | [AISA](https://aisa.one) Anthropic-compatible endpoint (`claude-sonnet-5-5`) via `@ai-sdk/anthropic` ([src/lib/models.ts](src/lib/models.ts)) |
| `web_search` / `web_fetch` tools | AISA data tools over its MCP server: `aisa_search` → `aisa_schema` → `aisa_run`, which quotes first and auto-runs only below AISA's limit (larger spend goes through `request_approval`) ([src/lib/aisa.ts](src/lib/aisa.ts)); `web_fetch` is kept |
| Vault: ciphertext in Postgres, key in Blob | AES-256-GCM, HKDF-derived from `SECRET_ENCRYPTION_KEY`, AAD-bound to user and item |
| Native Kernel autofill by handle | `fill_from_vault`: the decrypted values are injected by a Playwright script on Kernel. The script returns only a count, the filled fields are masked in screenshots, and any leaked value is redacted from tool output and stored transcripts |
| Personal Info memory, Workstreams | `profiles` and `workstreams` tables (100 max, 8 recalled, revision-checked, forgetting keeps a tombstone) |

## Flow

```
iMessage → Linq → POST /linq/webhook (signature verified)
  → inbound-message task
      ├─ thread has a WAITING token? → wait.completeToken(text)   (answers ask_user / request_approval)
      └─ else → agent-turn.trigger({ concurrencyKey: threadId })
                 ├─ send_message / ask_user / request_approval
                 ├─ run_browser → browser-worker.triggerAndWait (Kernel + Playwright + vault)
                 ├─ aisa_search / aisa_schema / aisa_run (AISA data APIs), web_fetch
                 ├─ update_profile, save/list/forget_workstream
                 ├─ list_vault, request_vault_setup (signed 1h link → /vault/new)
                 └─ create/list/update_schedule → schedules.create / delayed runs
scheduled-job / scheduled-once → agent-turn (mode: scheduled)
browser-janitor (every 30m) closes abandoned browsers
```

## Setup

Prerequisites: Node 24, pnpm 11, Postgres (Neon works), a trigger.dev project, Kernel, a Linq line, and an [AISA](https://aisa.one) API key (models and data APIs).

1. `pnpm install`
2. `cp .env.example .env` and fill it in. Generate the encryption key:
   ```bash
   openssl rand -base64 32
   ```
3. Put your project ref in `.env` as `TRIGGER_PROJECT_REF=proj_…`. That file is gitignored, so the ref stays out of the repo. Load it (`set -a; . ./.env; set +a`) before running `trigger` commands.
4. Run the database migrations:
   ```bash
   pnpm db:migrate
   ```
5. Add the same env vars to the trigger.dev project (Dashboard → Environment Variables): `DATABASE_URL`, `AISA_API_KEY`, `KERNEL_API_KEY`, `LINQ_API_V3_API_KEY`, `SECRET_ENCRYPTION_KEY`, `PUBLIC_URL`, `ALLOWED_PHONE_NUMBERS`, and the optional model overrides.
6. Run the tasks locally:
   ```bash
   pnpm dev
   ```
7. Run the webhook and vault server. Locally use `pnpm dev:server`. In production, deploy `src/index.ts` (a Hono app) to Vercel (`vercel.json` sets the Hono preset) or any Node host. It needs `TRIGGER_SECRET_KEY`, `DATABASE_URL`, `SECRET_ENCRYPTION_KEY`, `PUBLIC_URL`, `LINQ_API_V3_API_KEY` and `LINQ_WEBHOOK_SECRET`.
8. In Linq, add a webhook subscription to `https://<PUBLIC_URL>/linq/webhook?version=2026-02-03` for `message.received`.
9. Deploy the tasks:
   ```bash
   pnpm run deploy
   ```

Only numbers in `ALLOWED_PHONE_NUMBERS` are served. Text `/reset` to clear the conversation history. Memory and the vault are kept.

## Talking to it without Linq

The `test-chat` task sends a message as if it arrived from a phone number on thread `test:<phone>`. Replies are logged on the `agent-turn` run (`metadata.outbound`) instead of texted. The number must be in `ALLOWED_PHONE_NUMBERS`. A message sent while a turn waits on a question or approval answers it.

```bash
./node_modules/.bin/trigger tasks trigger test-chat --env prod --payload '{"phone":"+15550000001","text":"hey, what can you do?"}'
```

## Not ported (yet)

- **Web workspace and chat UI** (Next.js + Better Auth + tRPC). Identity here is the Linq sender number plus an allowlist, and the vault is added through signed one-hour links.
- **Google Gmail, Calendar and Contacts** tools (optional in the original).
- **Stripe Link wallet** (disabled in the original too).
- Eve evals and browser benchmarks.
- Tapback reactions and contact-card sharing.

## Tests

```bash
pnpm test
```

```bash
pnpm typecheck
```

The tests cover vault encryption and AAD binding, signed-link tampering and expiry, the autofill script against real DOM forms (login and a card form with selects), secret redaction, webhook signature rejection, and the vault and artifact link guards.

## License

MIT. See [LICENSE](LICENSE). Based on [OpenInstinct](https://github.com/Merit-Systems/OpenInstinct) by Merit Systems, Inc., also MIT. Its agent and browser-worker instructions are adapted here.
