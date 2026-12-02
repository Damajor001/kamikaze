# KAMIKAZE — Stage 1 (sign-up + Burn) + Stage 2 (Dare) + Stage 3 (Team Tasks)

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
 Teams tab ──RPC─────────────────────────────────────▶   teams, team_members, team_tasks, task_assignments, task_proofs
 live camera ─▶ JPEG ─▶ Storage "team-proofs" ───────▶   Edge function team-proof ──▶ Groq (advisory, reviewers only)
 badges ◀── Realtime postgres_changes (task_assignments)  pg_cron "kamikaze-team-sweep" every minute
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

## Stage 3: Team Tasks (`supabase/migrations/0003_stage3_teams.sql`)

Any player creates a team (becomes its one **admin**), others join by invite code or link (`#/join/<CODE>`). Roles: admin,
**task manager**, member. The admin or a task manager assigns tasks to one or more members; members prove them with a live
photo + optional note + their own task code; the admin or a task manager approves or rejects.

| Rule | Where |
|---|---|
| Create: name 2–60, creator = admin, 8-char invite code (no 0/O/1/I), bonus 20%, max 10 teams owned | `create_team()` |
| Join by code (case/space-insensitive), only while invites are open, max 100 members; joining twice is a no-op. `peek_invite()` shows only the team name + size to someone holding the code | `join_team()`, `peek_invite()` |
| Admin only: promote/demote task managers, remove members (not the admin), rename, bonus 0–100%, open/close invites, new code | `set_member_role()`, `remove_member()`, `update_team_settings()`, `rotate_invite_code()` |
| Assign (admin or task manager): title 1–120, details ≤1000, deadline 15 min – 30 days, stake 0–1000 (must be ≤ each assignee's Nerve), 1–50 assignees who must be members, optional resubmits with max attempts 2–10 (off = 1 attempt). The team bonus is snapshotted on the task. Each assignee gets their own WORD-NN code | `create_team_task()` |
| **Stake hold:** stake 0 → active at once. Stake > 0 → the member must **accept** (stake held then, checked against current Nerve) or decline (nothing taken) | `respond_team_task()` |
| Proof: photo uploaded to `team-proofs/<uid>/<assignment>/<uuid>.jpg` (storage policy: the assignee, still in the team, active assignment, before the deadline, attempts left, ≤ max_attempts objects in the folder). Server time = storage `created_at` ≤ deadline. One pending proof at a time; a photo can't be reused | storage policy + `submit_team_proof_internal()` (service role, via edge function `team-proof`) |
| AI check: advisory, **reviewers only**. Stored on the proof; members can't read `ai_verdict`/`ai_reason` (column privileges) and the edge function doesn't return it to them. Reviewers get it via `team_review_queue()` | `set_team_proof_ai()`, `team_review_queue()` |
| Review (admin or task manager, never your own proof): approve → stake + round(stake × bonus%) back, team score +1. Reject needs a reason (≥3 chars). If resubmits are on, attempts remain and the deadline hasn't passed → back to active; otherwise → **failed**, stake lost. Decisions are final | `review_team_proof()` → `_ta_approve()` / `_ta_fail()` |
| Pending proofs **never auto-approve** and the deadline never fails them; they wait in the reviewer queue with their age | `team_sweep()` skips `review` |
| Deadline passed: accepted/active with no proof → failed (`missed`, stake lost); staked task never accepted → failed (`not_accepted`, nothing was held). 10-min upload grace as in Dare (a photo stamped before the deadline but not recorded is recorded for review, AI "not checked") | `team_sweep()` via pg_cron every minute + `sweep_my_team_tasks()` lazily |
| Cancel a task (admin or task manager): open assignments cancelled, held stakes refunded, waiting proofs closed | `cancel_team_task()` |
| Remove member: their open assignments cancelled + refunded, then they see nothing. Leave (non-admin): accepted unfinished tasks are forfeited (failed, `left`), unaccepted offers just close | `remove_member()`, `leave_team()` |
| Dashboard: per-member score + completed / failed / pending; inbox counts | `team_member_stats()`, `team_inbox()`, `mark_assignment_seen()` |
| CSV export (admin or task manager): one row per task × member with stake, bonus, payout, attempts, status, resolved_by/at, last review reason + reviewer. Built client-side (formula-injection guard, UTF-8 BOM) | `team_export_rows()` + `exportTeamCsv()` |

Schema: `teams(id, name, owner_id, invite_code unique, invites_open, bonus_pct, created_at)`,
`team_members(team_id, user_id, role admin|manager|member (one admin per team), score, joined_at)`,
`team_tasks(id, team_id, created_by, title, details, deadline, stake, bonus_pct, allow_resubmit, max_attempts, cancelled_at, created_at)`,
`task_assignments(id, task_id, team_id, user_id, code, status offered|active|review|approved|failed|declined|cancelled, stake_held, attempts,
accepted_at, payout, resolved_by approved|rejected|missed|not_accepted|declined|cancelled|removed|left, resolved_at, seen_member, created_at)`,
`task_proofs(id, assignment_id, task_id, team_id, user_id, attempt_no, storage_path unique, note ≤300, taken_at (storage time), submitted_at,
ai_verdict, ai_reason, review_status pending|approved|rejected|void, review_reason, reviewed_by, reviewed_at)`.

RLS: teams / members / tasks / assignments readable only by members of that team (`is_team_member()`); `task_proofs` rows: your own,
or all in the team if you are admin/manager (`is_team_reviewer()`), and never the AI columns. No write grants anywhere; non-members see
nothing. Bucket `team-proofs` (private, 6 MB, images): insert = `team_upload_ok(name)`, read = `team_photo_readable(name)` (own photos while
in the team, or recorded proofs for reviewers).
Client RPCs: `create_team, peek_invite, join_team, set_member_role, remove_member, leave_team, update_team_settings, rotate_invite_code,
create_team_task, respond_team_task, review_team_proof, cancel_team_task, sweep_my_team_tasks, mark_assignment_seen, team_member_stats,
team_export_rows, team_review_queue, team_inbox` (+ RLS helpers `team_role, is_team_member, is_team_reviewer`).
Service role only: `submit_team_proof_internal, set_team_proof_ai, team_sweep`. Helpers `_ta_*`, `_invite_code` not callable by clients.
Realtime: `public.task_assignments` added to `supabase_realtime`.

Edge function `team-proof` (`supabase/functions/team-proof/index.ts`, `verify_jwt=false`, auth checked in code):
`POST {assignment_id, path, note?}` → records the attempt → runs the advisory AI check (same untrusted-image prompt as Dare, task title +
details as data) → returns `{status:'review', proof_id, attempt_no, ai_checked}` (no verdict to the member).

**Navigation (6 → 5 tabs):** Fuses · Dare · **Teams** · **Inbox** · Profile. Witness moved into Inbox (which also lists team proofs to
review, your team tasks to accept/prove, and dares to answer/judge). History is a link on Fuses and Profile; the KIA leaderboard is a link on
Dare and Profile. Old routes (`#/witness`, `#/history`, `#/ranks`) still work. Badges: Dare (dare inbox), Teams (to review + to answer +
unseen results), Inbox (everything waiting on you).
Team screens: `#/teams` (list, join by code, create), `#/join/<CODE>`, `#/team/<id>/tasks|members|review|settings`, `#/team/<id>/new`,
`#/task/<taskId>` (task detail: your code, accept/decline, note + live camera, attempts and rejection reasons; reviewers see every assignee
and can cancel). Tasks list filters: All / Mine / Open / In review / Approved / Failed.
Two app-wide fixes came with it: a screen that finishes loading after you've moved on no longer paints over the new one (stale-view guard in
`shell()`), and a realtime/polling refresh of the same screen keeps text you were typing.

Stage 3 judgement calls (change if you disagree):
- **Stake is held on accept, not on assignment**, so a coordinator can never take Nerve without the member's consent. A staked task left
  unanswered at the deadline counts as **failed** (`not_accepted`) in the dashboard but costs nothing. Stake-0 tasks need no accept.
- Bonus = round(stake × team bonus%), no minimum (stake 0 → bonus 0, score still +1). Changing the team bonus affects new tasks only.
- One admin per team (the creator); the admin role can't be transferred, removed or leave yet. Managers can assign, review and cancel but
  not change roles, remove people, or edit settings.
- A reviewer can't judge their own proof (an admin assigned to themselves needs a task manager, and vice versa).
- Members see every task and every assignment status in their team (transparency), but only their own proof rows/photos.
- A rejection after the deadline is always final, even with resubmits on. A pending proof stamped before the deadline stays reviewable forever.
- Invite holders can see a team's name and size before joining (`peek_invite`), nothing else.
- Deadline window for team tasks is 15 min – 30 days (Burn/Dare stay at 7 days).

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
SUPABASE_ACCESS_TOKEN=sbp_... scripts/sql.sh supabase/migrations/0003_stage3_teams.sql
# Edge functions:
SUPABASE_ACCESS_TOKEN=sbp_... scripts/deploy-function.sh check-proof
SUPABASE_ACCESS_TOKEN=sbp_... scripts/deploy-function.sh dare-proof
SUPABASE_ACCESS_TOKEN=sbp_... scripts/deploy-function.sh team-proof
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
  Stage 3 deploy: run 46837445198 (commit 94dc4c7) then run 46839005499 (commit ac2686d, stale-view + typed-text fix), both success
  (2026-12-02 ~03:00 / ~03:12 EST); live bundle `index-C0iFuMlK.js` and SW cache `kamikaze-v3` verified.
- **Cloudflare mirror:** upload the contents of `dist/` (zip with `index.html` at the root).
- **Netlify (fallback):** `netlify.toml` is included (build `npm run build`, publish `dist`), or drag-drop `dist/`.

## Tests (`tests/`)

Last full run 2026-12-02 (Stage 3), all against the live project:

| Suite | How | Last result |
|---|---|---|
| Stage 1 SQL outcomes + RLS | `scripts/sql.sh tests/outcomes_test.sql` | 26/26 (`last_sql_results.json`) |
| Stage 1 browser e2e (2 users, fake camera) | `node tests/e2e.mjs http://localhost:4173/` after `npm run build && npx vite preview` | 13/13, 0 console errors (`last_e2e_results.json`). Witness step now goes through the Inbox tab, history through the Fuses link. With `GROQ_API_KEY` live, the fake-camera pattern gets a real "AI fail", so the test checks the fail path; unchecked itself is covered in SQL |
| Stage 1 REST/RLS/storage + live pg_cron burn | right after the e2e (it uses its proofs): `python3 tests/rest_rls_test.py light` → push deadline −11 min → wait for the next minute tick → `check <fuse_id>` | 20/20 (`last_rest_results.json`) |
| Stage 2 SQL outcomes + RLS (3 users) | `scripts/sql.sh tests/dare_test.sql` (needs exactly users a, b, c) | 46/46 (`last_dare_sql_results.json`) |
| Stage 2 REST/storage/edge/pg_cron | `python3 tests/dare_rest_test.py setup` → wait ~70 s → `check` | 36/36 (`last_dare_rest_results.json`) |
| Stage 2 browser e2e (3 users) | `node tests/dare_e2e.mjs <url>` | 28/28 local and **live** (`last_dare_e2e_results*.json`). Leaderboard reached via the Dare tab link; the one-shot helper now waits for the PROOF SENT box, not the toast (a pre-existing timing race) |
| **Stage 3 SQL outcomes + permissions** (5 users: A admin, B manager, C/E members, D non-member) | `tests/create_test_users.sh a b c d e` → `scripts/sql.sh tests/team_test.sql` | **103/103** (`last_team_sql_results.json`): create/join/closed invites/peek, every role permission (member/manager/non-member can't promote, remove, assign, approve, cancel, export), stake hold on accept + decline, storage upload/read policies, proof RLS (own vs other member vs reviewer vs non-member), AI column hidden from members, reviewer queue, reject needs a reason, approve payout + score, resubmit then final reject, resubmits off, reject after deadline, pending proof never auto-approved (3 days old), missed deadline + unaccepted via `team_sweep()`, upload grace, late photo, self-review blocked, cancel refunds, remove refunds + hides team, leave forfeits, dashboard counts, CSV rows (13 rows, exact statuses/payouts/reasons), no direct writes / internals (8 refusals), Nerve never negative |
| **Stage 3 REST/storage/edge/pg_cron** (real JWTs) | `python3 tests/team_rest_test.py setup` → wait ~70 s → `check` (run with the normal env: the script bypasses the proxy for REST itself, SQL needs it) | **50/50** (`last_team_rest_results.json`): RLS for non-member/anon, storage folder rules, edge-function auth, real Groq advisory = **pass** on a paper photo with the code (2.6 s), member gets no verdict and can't read the AI columns, reviewer queue, member can't approve/PATCH, internals refused, export rows, live **pg_cron**: missed → failed, unanswered → failed (nothing held), 2-day-old pending proof still in review, Nerve + dashboard after cron |
| **Stage 3 browser e2e** (4 users: admin, task manager, member, non-member; fake camera) | `KMZ_HP=$HTTPS_PROXY env -u HTTPS_PROXY -u HTTP_PROXY node tests/team_e2e.mjs <url>` (needs users a b c d; ~100 s) | **31/31** local and **31/31 on the LIVE site**, 0 console errors (`last_team_e2e_results*.json`, `shots/team-*.png`): create team, join by link and by code, non-member blocked, promote, member UI has no coordinator controls, assign staked task with resubmits, badges, accept holds stake, proof with note, member sees no AI, member can't approve, reviewer queue (photo, age, note, code, AI), reject needs reason, resubmit, approve pays 10+2, live pg_cron fails a missed task (7–24 s), dashboard counts, filters, CSV download (header + 2 exact rows, file name), member can't export, leave team |
| Live site smoke (sign-up, manifest, SW) | `node tests/live_signup.mjs https://damajor001.github.io/kamikaze/ <email> <pw>` | 6/6, 0 console errors, after the Stage 3 deploy (`last_live_results.json`) |
| Real AI check, Burn (Stage 1) | `python3 tests/live_check_proof.py <email> <pw>` | AI pass (Stage 1 run, `last_ai_check.json`) |

Total this run: 418 checks (incl. the live-site reruns), all passing. After the runs every `kmz-test-*` user was deleted (`tests/delete_test_users.sh`): 0 test users,
0 fuses/proofs/dares/teams/assignments, 0 storage objects. The one real player account (SKI----) was untouched (Nerve 100).

Run browser/REST parts with no proxy env (`env -u HTTPS_PROXY -u HTTP_PROXY ...`) except where noted; SQL goes through the Management API
(`scripts/sql.sh`, needs the proxy or `SUPABASE_ACCESS_TOKEN`). Test users: `tests/create_test_users.sh [a b c d e]` (default a b c).
`scripts/sql.sh tests/reset_test_users.sql` between suites (also deletes test-owned teams and team-proofs objects). Don't run two suites
that touch the same users at once (stakes from one break the other's Nerve checks). The Stage 2 SQL suite expects only users a, b, c.
`tests/delete_test_users.sh` at the end. Only `kmz-test-*@example.com` accounts are touched.

Not yet tested: a real phone camera, iOS install prompt, Realtime on a flaky mobile network (polling covers it), teams near the 100-member cap.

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
- Teams: the admin role can't be transferred and a team can't be deleted yet; no task editing (cancel + re-assign instead); no deadline
  extension. Proof is photo only (no video/files). No push/email notifications: badges, Realtime and the 30 s poll only.
- Teams: an admin/manager and a member who collude can farm Nerve through the approval bonus (points only, no money). Worth a cap
  (e.g. bonus per day) before Nerve means anything.
- Teams: the AI advisory runs on every team proof too (shared Groq free quota with Burn and Dare).
- Anti-cheat is "raise the cost", not proof: the fuse code + live camera + server time stop reused/stock photos,
  but a determined user can still stage a photo. Witness mode is the stronger check.
