# Bot dashboard

A private website for your group: what the bot is doing right now and what it's made of. It runs as a second Vercel project that reads the bot's own Redis and Blob store. It never calls the bot or your Qwen PC, so looking at it costs nothing extra.

| Page | What it shows | Where it comes from |
|---|---|---|
| Overview | Live status, yesterday's journal headline, counts | everything below |
| Status | Phone link, model mode, today's messages, upcoming reminders, overnight jobs, open polls (refreshes every 30 s) | the bot's Redis keys |
| Turns | Every answer: model, time taken, tools, tokens, cost | `agent/hooks/turn-log.ts` |
| Journal | A diary of the chat, one entry a day: topics, decisions, best lines, who talked, links | `agent/lib/journal.ts` (needs `CHAT_LOG=on`) |
| Links | Every link shared in the chat, searchable | the journal |
| Pages | Every document and page the bot made, with links and search (ones from before this page existed appear after their next change) | `agent/lib/docs.ts` |
| Stats | Messages per day and per person | the journal |
| Memory | The bot's long-term notes, read-only | eve file memory in Blob |
| Prompt | The bot's instructions and skills, read-only | `scripts/dashboard-manifest.mjs` at each deploy |
| Tools | Its tools and schedules | same |
| Changes | Commits on main from the last 30 days | same (needs `EVE_SELF_MODIFICATION_GITHUB_TOKEN`) |
| Admin | Switch the model mode, end Claude's stand-in | a second passcode |

Everything is behind one passcode for the group (`DASHBOARD_PASSCODE`), and the admin page behind another (`ADMIN_PASSCODE`).

## Set it up

In Claude Code, run `/setup-dashboard`. Or by hand:

1. **Bot project:** set `CHAT_LOG=on` (only if the group agrees: it keeps every message for `CHAT_LOG_DAYS`, 90 by default), `DASHBOARD_URL` and `DASHBOARD_REVALIDATE_SECRET` (`openssl rand -hex 24`). Redeploy.
2. **Dashboard project:** create a second Vercel project from the same GitHub repo with **Root Directory `dashboard`**. Connect the bot's Upstash database and Blob store to it as well, then set the rest of [`.env.example`](.env.example). Deploy.
3. Open the site, sign in with `DASHBOARD_PASSCODE`, and share the link and passcode with the group.

Pushing to `main` then deploys both projects. Vercel skips the dashboard build when nothing under `dashboard/` changed (the "Ignored Build Step" set by `/setup-dashboard`).

## How it works

Next.js 16 with Cache Components. Each page has a static shell (header and rail) that is prerendered, and a `<Suspense>` hole with `<Gate>` (checks the passcode cookie) around a server component. That component reads data through functions in `lib/data/` marked `"use cache: remote"`, each tagged (`lib/data/tags.ts`). Data that only changes when the bot changes it (journal, manifest) is cached until the bot calls `POST /api/revalidate` with the tag (`agent/lib/dashboard.ts`). Live data (status, turns) is cached for 15–60 seconds, shared by every visitor.

Styling: [NERV-UI](https://github.com/mdrbx/nerv-ui) colors, fonts and charts, with [ui-sdk](https://ui-sdk.dev) for the search field.

```bash
cp .env.example .env.local   # fill it in (read-only Redis token is enough to look)
npm install && npm run dev
```
