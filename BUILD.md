# KAMIKAZE — Stage 1 build (sign-up + Burn)

Commit, then risk losing it. Light a fuse on a task, stake Nerve, prove it with a live photo that shows the
task **and** the fuse code, or the fuse burns.

## Architecture

```
 Browser PWA (Vite + vanilla JS + supabase-js)          Supabase project usqytwityfysqaezpsok (eu-west-1, free)
 ─────────────────────────────────────────────          ──────────────────────────────────────────────────────
 index.html / src/main.js / src/style.css   ──REST──▶   Postgres: profiles, fuses, proofs (RLS on all)
 manifest + sw.js + icons (installable)      ──RPC──▶   SECURITY DEFINER functions (all Nerve/streak changes)
 getUserMedia camera ─▶ JPEG ─▶ Storage ─────────────▶   Storage bucket "proofs" (private, 6 MB, images only)
                              └─▶ functions.invoke ──▶   Edge function check-proof ──▶ Groq vision (qwen/qwen3.8-27b)
                                                         pg_cron "kamikaze-burn-expired" every minute
```

Static hosting: any static host. `vite.config.js` uses `base: './'`, so one build works at `/` (Netlify) or
`/kamikaze/` (GitHub Pages). Routing is hash-based (`#/fuse/<id>`), so no server rewrites are needed.

Config is baked at build time from `.env.production`:
`VITE_SUPABASE_URL`, `VITE_SUPABASE_KEY` (the **publishable** key; safe in the browser because RLS protects data).

## Rules (all enforced in Postgres, never by the client)

| Rule | Where |
|---|---|
| Sign-up creates profile: Nerve 100, streak 0, display name from sign-up metadata | trigger `handle_new_user` on `auth.users` |
| Light: title 1–120 chars, deadline 15 min – 7 days, stake 5 … current Nerve, optional forfeit (≤200), optional witness = existing user's email (not self). Stake deducted on light. Code = WORD-NN | `light_fuse()` |
| Proof: photo uploaded to `proofs/<uid>/<fuse_id>/<uuid>.jpg` (storage policy: owner, active fuse, before deadline, attempts < 5). Server time = storage object's `created_at`, must be ≤ deadline. Max 5 attempts | storage policy + `submit_proof_internal()` (service_role only) |
| AI pass → stake + bonus (20% of stake, min 2), streak +1 | `apply_ai_verdict()` → `_survive()` |
| AI fail/unavailable + witness → owner sends to witness; fuse goes to `review` | `send_to_witness()` |
| Witness approve → same as AI pass. Reject → fuse back to `active` (or burns if past deadline) | `witness_review()` |
| No witness + AI unavailable → "finish unchecked": stake back, no bonus, streak unchanged | `finish_unchecked()` |
| Deadline passes with no accepted proof → burned: stake lost, streak 0, forfeit public | `burn_expired()` via pg_cron every minute + `sweep_my_fuses()` on app load / every 30 s while open |
| Nerve never below 0 | `check (nerve >= 0)` + stake ≤ balance |

Judgement calls (change if you disagree):
- **Grace window:** if a proof was stamped in the last 10 minutes before the deadline, the burn waits until
  deadline + 10 min so the AI result / witness hand-off can land. A proof stamped after the deadline is never accepted.
- **Witness review window:** a fuse in `review` gives the witness until deadline + 24 h; unreviewed → burns.
- An "AI unavailable" check still uses one of the 5 attempts.
- Finish-unchecked requires an actual proof photo taken before the deadline while the AI was unavailable.
- Public profile (`#/u/<id>`, signed-in users) shows name, Nerve, streak, counts and burned forfeits only.
  Profiles (name/Nerve/streak) are readable by any signed-in user; fuses and proofs are private.

## Schema (`supabase/migrations/0001_stage1_burn.sql`)

- `profiles(id → auth.users, display_name, nerve ≥0 default 100, streak, best_streak, created_at)`
- `fuses(id, user_id, title, deadline, stake ≥5, forfeit_note, code, witness_id, status active|review|survived|unchecked|burned, attempts 0..5, reward, resolved_by ai|witness|unchecked|burn, created_at, resolved_at)`
- `proofs(id, fuse_id, user_id, storage_path unique, submitted_at (server), ai_verdict pending|pass|fail|unavailable, ai_reason, witness_status none|pending|approved|rejected, witness_note, reviewed_at, created_at)`

RLS:
- `profiles`: select for authenticated. No insert/update/delete grants.
- `fuses`: select where `user_id = auth.uid()` or `witness_id = auth.uid()`. No write grants.
- `proofs`: select own, or (as the fuse's witness) once it was sent to you. No write grants.
- `storage.objects` (bucket `proofs`): insert only into your own `<uid>/<fuse_id>/` folder for your active,
  unexpired fuse with attempts left; read by the owner, or by the witness for proofs sent to them. No update/delete.

Client-callable RPCs (granted to `authenticated`): `light_fuse`, `send_to_witness`, `witness_review`,
`finish_unchecked`, `sweep_my_fuses`, `update_display_name`, `get_public_profile`.
Service-role only: `submit_proof_internal`, `apply_ai_verdict`, `burn_expired`. Helpers `_survive`, `_burn`,
`_fuse_code` are not callable by clients.

## Edge function `check-proof` (`supabase/functions/check-proof/index.ts`)

`POST /functions/v1/check-proof {fuse_id, path}` with the user's access token.
1. Verifies the token (`auth.getUser`), deployed with `verify_jwt=false` because the project uses the new
   asymmetric JWT signing keys; auth is checked in code.
2. `submit_proof_internal` enforces ownership, active fuse, attempts, server timestamp ≤ deadline.
3. If `GROQ_API_KEY` is set: downloads the photo, sends it to Groq (`GROQ_MODEL`, default `qwen/qwen3.8-27b`;
   Llama 4 Scout was shut down by Groq on 2026-07-17). The system prompt marks all image text and the task title
   as untrusted data, flags injection attempts. The model only reports `task_done` and the **code text it reads**;
   the server itself compares that text to the real code, so the model never decides "pass" alone.
4. No key / Groq error / timeout → verdict `unavailable` ("AI check unavailable"), so the witness or
   finish-unchecked path opens.

## Deploy

```bash
npm ci && npm run build            # → dist/
# DB (re-runnable):
SUPABASE_ACCESS_TOKEN=sbp_... scripts/sql.sh supabase/migrations/0001_stage1_burn.sql
# Edge function:
SUPABASE_ACCESS_TOKEN=sbp_... scripts/deploy-function.sh
# Groq key (free at console.groq.com/keys): dashboard > Edge Functions > Secrets > GROQ_API_KEY, or
SUPABASE_ACCESS_TOKEN=sbp_... scripts/set-groq-key.sh
```

Auth config already applied (Management API `PATCH /v1/projects/{ref}/config/auth`):
`mailer_autoconfirm=true` (pilot: no confirmation emails), `password_min_length=8`,
`site_url=https://damajor001.github.io/kamikaze/`, allow list adds `http://localhost:5173/**`.
Update `site_url` / `uri_allow_list` if you host elsewhere (e.g. Netlify).

Hosting:
- **GitHub Pages (LIVE):** https://damajor001.github.io/kamikaze/ — repo https://github.com/Damajor001/kamikaze
  (public). Every push to `main` runs `.github/workflows/pages.yml` (build + deploy); Pages Source = GitHub Actions.
  First deploy: run 46824597150, commit 2441161, success (2026-12-02 01:26 EST). `base: './'` is correct for `/kamikaze/`.
- **Netlify (fallback):** `netlify.toml` is included (build `npm run build`, publish `dist`), or drag-drop `dist/`.

## Tests (`tests/`)

| Suite | How | Last result |
|---|---|---|
| SQL outcome functions + RLS | `tests/outcomes_test.sql` via `scripts/sql.sh` (needs test users) | 26/26 pass (`last_sql_results.json`) |
| Browser end-to-end (headless Chromium, fake camera) | `node tests/e2e.mjs http://localhost:4173/` after `npm run build && npx vite preview` | 13/13 pass, 0 console errors (`last_e2e_results.json`, `shots/`) |
| **Live site smoke** (deployed URL): render, manifest, UI sign-up → Nerve 100, service worker, console errors | `node tests/live_signup.mjs https://damajor001.github.io/kamikaze/ <email> <pw>` (no proxy env) | 6/6 pass, 0 console errors, 2026-12-02 (`last_live_results.json`, `shots/live-*.png`) |
| **Real AI check** (Groq via `check-proof`): light fuse, upload paper photo showing the code, invoke | `python3 tests/live_check_proof.py <email> <pw>` | verdict **pass** in 4.9 s, fuse → survived, reward 12, 2026-12-02 (`last_ai_check.json`) |
| REST/RLS/storage/edge-function + live pg_cron burn | `python3 tests/rest_rls_test.py light`, push deadline back 11 min by SQL, wait ~60 s, `python3 tests/rest_rls_test.py check <fuse_id>` | 20/20 pass (`last_rest_results.json`) |

Test users: `tests/create_test_users.sh` (admin API, secret key) → run suites → `tests/reset_test_users.sql` →
delete the users (`DELETE /auth/v1/admin/users/<id>` or `delete from auth.users where email like 'kmz-test-%@example.com'`).

`GROQ_API_KEY` is set (edge-function secret); a real Groq verdict has been confirmed. Live test user was deleted with the
admin API after the run (storage object removed first; 0 rows left in auth/profiles/fuses/proofs/storage).

Not yet tested: a real phone camera, iOS install prompt, a negative AI verdict (wrong code / no code) on the live model.

## Limits (free tiers)

- Supabase free: 500 MB DB, 1 GB storage, 50k MAU, 500k edge-function calls/month; project pauses after
  7 days without activity (cron alone may not count; open the dashboard to resume).
- Groq free: about 30 requests/min, 1,000/day on the vision model, and preview models can be retired at short notice;
  swap `GROQ_MODEL` secret without redeploying code.
- Built-in Supabase SMTP is rate-limited, so email confirmation and password-reset emails are off / not built
  for the pilot. Add custom SMTP before public launch.
- Anti-cheat is "raise the cost", not proof: the fuse code + live camera + server time stop reused/stock photos,
  but a determined user can still stage a photo. Witness mode is the stronger check.
