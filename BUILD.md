# KAMIKAZE — Stage 1 (sign-up + Burn) + Stage 2 (Dare)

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
 Dare tab / Ranks tab ──RPC──────────────────────────▶   dares table (RLS: the two parties only) + dare RPCs
 one-shot camera ─▶ JPEG ─▶ Storage "dare-proofs" ───▶   Edge function dare-proof ──▶ Groq (advisory only)
 inbox badge ◀── Realtime postgres_changes (dares) ──    pg_cron "kamikaze-dare-sweep" every minute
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

## Stage 2: Dare (`supabase/migrations/0002_stage2_dare.sql`)

A player dares another existing player. Each side stakes Nerve; the target gets ONE proof photo; the challenger judges it.

| Rule | Where |
|---|---|
| Find the target by display name (contains, max 10 results) or exact email. Emails are never returned | `find_players()` |
| Send: task 1–120, deadline 15 min – 7 days, both stakes ≥ 5, challenger stake ≤ own Nerve, target stake ≤ target's Nerve. Self-dare blocked (function + table `check`). Challenger stake held on send. Code = WORD-NN via `_fuse_code()` | `send_dare()` |
| Accept: target only, before the deadline, target stake ≤ current Nerve, held on accept. Decline: challenger refunded | `respond_dare()` |
| Unanswered at the deadline → `expired`, challenger refunded | `dare_sweep()` (pg_cron every minute + `sweep_my_dares()` lazily) |
| One shot: storage insert policy allows ONE object per dare folder `dare-proofs/<target>/<dare>/`, by the target, while the dare is `accepted` and before the deadline. `submit_dare_proof_internal` (service role, via edge function) only accepts the first photo, stamped by storage ≤ deadline → status `review` | `dare_upload_ok()` policy + `submit_dare_proof_internal()` |
| AI check: advisory only. `dare-proof` runs the Burn vision prompt, stores pass/fail/unavailable + reason for the challenger. Never changes the outcome | `set_dare_ai()` |
| Approve → target gets both stakes, streak +1 (best_streak updated), dares_survived +1 | `review_dare()` → `_dare_survive()` |
| Reject (reason ≥ 3 chars required) → KIA: challenger gets both stakes, target KIA +1 | `review_dare()` → `_dare_kia()` |
| No verdict 24 h after submission → auto-approved (same payout as approve) | `dare_sweep()` |
| Accepted, no proof by the deadline → KIA | `dare_sweep()` |
| Leaderboard: rank by dares survived (ties: fewer KIA), shows KIA + Nerve; signed-in only; top 100 | `get_leaderboard()` |
| Wall of KIA: dares lost, task + challenger name + date only (never photos, never the rejection reason) | `get_public_profile()` → `kia_wall` |
| Inbox badge: incoming to answer + proofs to review + unseen results | `dare_inbox()`, `mark_dare_seen()` |

Schema: `profiles` + `dares_survived`, `kia`. `dares(id, challenger_id, target_id, task, deadline, challenger_stake, target_stake, code,
status pending|accepted|review|survived|kia|declined|expired, accepted_at, proof_path unique, proof_taken_at (storage time),
submitted_at (recorded time, starts the 24 h clock), ai_verdict none|pending|pass|fail|unavailable, ai_reason, review_note, reviewed_at,
resolved_by approved|auto_approved|rejected|no_proof|declined|expired, winner_id, payout, resolved_at, seen_challenger, seen_target, created_at)`.

RLS: `dares` select only where you are challenger or target; no write grants. Bucket `dare-proofs` (private, 6 MB, images):
insert = `dare_upload_ok(name)`; read = the target's own folder, or the challenger for the recorded `proof_path` (`dare_photo_readable`).
Client RPCs: `send_dare, respond_dare, review_dare, sweep_my_dares, find_players, mark_dare_seen, dare_inbox, get_leaderboard`.
Service role only: `submit_dare_proof_internal, set_dare_ai, dare_sweep`. Helpers `_dare_*` are not callable by clients.
Realtime: `public.dares` is in the `supabase_realtime` publication (RLS-filtered); the app also polls every 30 s.

Edge function `dare-proof` (`supabase/functions/dare-proof/index.ts`, `verify_jwt=false`, auth checked in code):
`POST {dare_id, path}` → records the one proof → runs the advisory AI check → returns `{status, ai_verdict, ai_reason}`.
Retrying the call with the same uploaded path is safe if the first call dropped; a different path is refused.

UI: tabs Fuses · Dare · Ranks · Witness · History · Profile. Dare tab segments Send dare / Incoming / Outgoing / To review
(`#/dare/send[/<uid>]`, `#/dare/in|out|review`), detail `#/dare/<id>` with countdown (deadline, or the 24 h auto-approve clock in review),
a big ONE SHOT box + confirm screen before the camera, and the challenger's verdict box (reject needs a reason).
Public profiles show dare counts, the Wall of KIA, and a "Dare <name>" button. Leaderboard at `#/ranks`.

Stage 2 judgement calls (change if you disagree):
- The challenger sets **both** stakes when sending (min 5 each). The target sees them before accepting. The send also checks the
  target's stake against their current Nerve, and accepting checks it again.
- Retake is allowed on the capture screen **before** sending (nothing has been submitted yet); once a photo is uploaded there is no second.
- A KIA does **not** reset the target's streak (the rules only say KIA +1); a survived dare adds to the same streak Burn uses.
- **Grace for an upload that never got recorded** (app closed mid-send): if a photo was stamped by storage before the deadline, the
  sweep waits up to 10 min for the edge function, then records it itself (AI = "not checked") so it goes to review, not KIA.
  The target also gets a "Finish sending my proof" button for that case.
- Max 5 unanswered dares from the same challenger to the same player (spam guard). No "withdraw" for a sent dare.
- Rejection reasons are shown to both parties but kept off the public Wall of KIA. Decisions are final.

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
SUPABASE_ACCESS_TOKEN=sbp_... scripts/sql.sh supabase/migrations/0002_stage2_dare.sql
# Edge functions:
SUPABASE_ACCESS_TOKEN=sbp_... scripts/deploy-function.sh check-proof
SUPABASE_ACCESS_TOKEN=sbp_... scripts/deploy-function.sh dare-proof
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
  Stage 2 deploy: run 46830453382, commit 1bbd5ac, success (2026-12-02 ~02:10 EST); live bundle `index-BPfKcz-N.js` verified.
- **Cloudflare mirror:** upload the contents of `dist/` (zip with `index.html` at the root).
- **Netlify (fallback):** `netlify.toml` is included (build `npm run build`, publish `dist`), or drag-drop `dist/`.

## Tests (`tests/`)

Last full run 2026-12-02 (Stage 2), all against the live project:

| Suite | How | Last result |
|---|---|---|
| Stage 1 SQL outcomes + RLS | `scripts/sql.sh tests/outcomes_test.sql` | 26/26 (`last_sql_results.json`) |
| Stage 1 browser e2e (2 users, fake camera) | `node tests/e2e.mjs http://localhost:4173/` after `npm run build && npx vite preview` | 13/13, 0 console errors (`last_e2e_results.json`). The finish-unchecked step now branches: with `GROQ_API_KEY` live the fake-camera pattern gets a real "AI fail", so the test checks the fail path (no unchecked option, 4/5 tries left). Unchecked itself is still covered in SQL |
| Stage 1 REST/RLS/storage + live pg_cron burn | `python3 tests/rest_rls_test.py light` → push deadline −11 min → wait 60 s → `check <fuse_id>` | 20/20 (`last_rest_results.json`) |
| **Stage 2 SQL outcomes + RLS** (3 users) | `scripts/sql.sh tests/dare_test.sql` | **46/46** (`last_dare_sql_results.json`): accept, decline, expire unanswered, approve, reject needs a reason, 24 h auto-approve, no proof before deadline, upload grace, proof after deadline, second submission, self-dare, over-balance (send + accept), third-party accept/review, RLS rows + photos, internal fns, inbox counts, leaderboard, Wall of KIA |
| **Stage 2 REST/storage/edge/pg_cron** (real JWTs) | `python3 tests/dare_rest_test.py setup` → wait ~70 s → `check` | **36/36** (`last_dare_rest_results.json`): one-shot storage policy, photo privacy, edge-function auth, real Groq advisory = **pass** on a paper photo with the code (2.9 s), cron expire / no-proof KIA / 24 h auto-approve |
| **Stage 2 browser e2e** (3 users A/B/C, fake camera) | `node tests/dare_e2e.mjs <url>` | **28/28**, 0 console errors (`last_dare_e2e_results.json`, `shots/dare-*.png`); live-site run in the table below |
| **Stage 2 browser e2e on the LIVE site** | `node tests/dare_e2e.mjs https://damajor001.github.io/kamikaze/` | **28/28**, 0 console errors, decline reached the challenger's open screen in 2.6 s via Realtime (`last_dare_e2e_results_live.json`) |
| Live site smoke (sign-up, manifest, SW) | `node tests/live_signup.mjs https://damajor001.github.io/kamikaze/ <email> <pw>` | 6/6, 0 console errors, re-run after the Stage 2 deploy (`last_live_results.json`) |
| Real AI check, Burn (Stage 1) | `python3 tests/live_check_proof.py <email> <pw>` | AI pass (Stage 1 run, `last_ai_check.json`) |

After the runs every `kmz-test-*` user was deleted (`tests/delete_test_users.sh`): 0 test users, 0 fuses/proofs/dares, 0 storage
objects left. One real player account (not a test user) was left untouched.

Run any suite with no proxy env for the browser/REST parts (`env -u HTTPS_PROXY -u HTTP_PROXY ...`); SQL goes through the
Management API. Test users: `tests/create_test_users.sh` (a, b, c; fetches the secret key via the Management API) →
suites (`scripts/sql.sh tests/reset_test_users.sql` between them) → `tests/delete_test_users.sh` (removes storage objects, then
the auth users; rows cascade; prints the remaining counts). Only `kmz-test-*@example.com` accounts are touched.

Not yet tested: a real phone camera, iOS install prompt, Realtime on a flaky mobile network (polling covers it).

## Limits (free tiers)

- Supabase free: 500 MB DB, 1 GB storage, 50k MAU, 500k edge-function calls/month; project pauses after
  7 days without activity (cron alone may not count; open the dashboard to resume).
- Groq free: about 30 requests/min, 1,000/day on the vision model, and preview models can be retired at short notice;
  swap `GROQ_MODEL` secret without redeploying code.
- Built-in Supabase SMTP is rate-limited, so email confirmation and password-reset emails are off / not built
  for the pilot. Add custom SMTP before public launch.
- Dare: two near-simultaneous uploads could both pass the one-object storage check (no unique index possible on
  `storage.objects`); only the first is ever recorded or judged. The AI check runs for every dare proof (Groq free quota).
- Realtime needs the dares publication + a live websocket; if it drops, the badge and screens refresh on the 30 s poll.
- Anti-cheat is "raise the cost", not proof: the fuse code + live camera + server time stop reused/stock photos,
  but a determined user can still stage a photo. Witness mode is the stronger check.
