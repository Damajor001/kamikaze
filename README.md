# KAMIKAZE

Commit, then risk losing it. Stage 1: **Burn** — light a fuse on a task, stake Nerve, prove it with a live
photo showing the task and your fuse code, or it burns (stake lost, streak reset, forfeit made public).
Stage 2: **Dare** — dare another player, both sides stake Nerve, they get ONE photo to prove it and you judge it.
Survive and they take the pot; fail and they're KIA on the leaderboard.
Stage 3: **Team Tasks** — make a team, invite people by code or link, assign tasks with deadlines and optional Nerve stakes,
members prove them with a live photo, and the admin or a task manager approves or rejects. Dashboard, review queue and CSV export.

PWA (Vite + vanilla JS) on Supabase (Postgres + RLS, Storage, Edge Functions, pg_cron) with a Groq vision check.
See [BUILD.md](BUILD.md) for architecture, schema, deploy and tests.

```bash
npm ci
npm run dev      # http://localhost:5173
npm run build    # dist/
```
