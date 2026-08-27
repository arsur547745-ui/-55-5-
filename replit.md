# Telegram referral stars bot

Telegram-бот для винагород за запрошення друзів, щоденних нагород, промокодів, завдань і заявок на вивід внутрішніх зірок.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 5000)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string
- Required secret: `TELEGRAM_BOT_TOKEN` — token from BotFather
- Optional env: `REFERRAL_REWARD`, `DAILY_REWARD`, `MIN_WITHDRAWAL` (default `15`), `TASK_REWARD`

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `artifacts/api-server/src/telegram.ts` — Telegram polling worker, menus, user flows and admin flows
- `lib/db/src/schema/index.ts` — users, balances, transactions, withdrawals, channels, tasks and promos
- `artifacts/api-server/src/routes/` — health/API routes

## Architecture decisions

- Telegram API is called with native `fetch` instead of a bot framework to keep the worker lightweight.
- Long polling is used so the bot works without a public webhook URL.
- Internal stars are stored as integer balances; withdrawal approval is manual in the Telegram admin panel.
- Mandatory channel membership is checked through `getChatMember` and cached briefly to avoid unnecessary Telegram API calls.
- Premium emoji are sent with Telegram HTML `tg-emoji` entities; keyboard labels keep Unicode fallbacks because Telegram does not parse message entities inside button text.

## Product

- Users receive a configurable star reward for each new referred user.
- Balance includes the referral link, daily reward shortcut and promo-code shortcut.
- Users can claim daily rewards, redeem promo codes, complete tasks, submit feedback and request withdrawals.
- Leaderboard includes top balances plus total users and total withdrawn stars.
- Admin access is limited to Telegram usernames `@xotvu` and `@F1eX007`.
- Admins can review withdrawals, broadcast text, manage mandatory channels, create tasks and promo codes, view bot statistics, and save a welcome sticker by sending one to the bot.
- Admins can set the feedback-channel link from the admin panel; users see it as a button on the feedback screen.

## User preferences

- The user explicitly requested a Telegram bot, not a separate web design.

## Gotchas

- The bot must be an administrator in required channels for membership checks to work reliably.
- Admin users need to open the bot at least once before withdrawal notifications can be delivered to them.

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
