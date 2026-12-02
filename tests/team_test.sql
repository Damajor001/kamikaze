-- KAMIKAZE Stage 3 Team Tasks tests. Needs kmz-test-a..e@example.com (tests/create_test_users.sh a b c d e).
-- UA = admin (creates the team), UB = task manager, UC and UE = members, UD = never joins (non-member).
-- Runs as postgres, impersonating users through request.jwt.claims; RLS checked with SET ROLE authenticated.
select set_config('storage.allow_delete_query', 'true', false);
delete from storage.objects where bucket_id in ('proofs','dare-proofs','team-proofs') and owner_id in
  (select id::text from auth.users where email like 'kmz-test-%@example.com');
delete from public.teams where owner_id in (select id from auth.users where email like 'kmz-test-%@example.com');
delete from public.dares where challenger_id in (select id from auth.users where email like 'kmz-test-%@example.com');
delete from public.fuses where user_id in (select id from auth.users where email like 'kmz-test-%@example.com');
update public.profiles set nerve = 100, streak = 0, best_streak = 0, dares_survived = 0, kia = 0
 where id in (select id from auth.users where email like 'kmz-test-%@example.com');

create temp table if not exists t_results(n serial, test text, ok boolean, detail text);
truncate t_results;
create or replace function pg_temp.chk(t text, ok boolean, d text) returns void language sql as $$
  insert into t_results(test, ok, detail) values (t, coalesce(ok, false), d);
$$;
create or replace function pg_temp.as_user(u uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, false);
$$;
create or replace function pg_temp.photo(u uuid, a uuid, at timestamptz) returns text language plpgsql as $$
declare p text := u::text || '/' || a::text || '/' || gen_random_uuid()::text || '.jpg';
begin
  insert into storage.objects(bucket_id, name, owner_id, created_at, metadata)
  values ('team-proofs', p, u::text, at, '{"mimetype":"image/jpeg","size":1}');
  return p;
end $$;
create or replace function pg_temp.nerve(u uuid) returns int language sql as $$ select nerve from public.profiles where id = u $$;
create or replace function pg_temp.asg(t uuid, u uuid) returns public.task_assignments language sql as $$
  select * from public.task_assignments where task_id = t and user_id = u $$;
create or replace function pg_temp.err(q text) returns text language plpgsql as $$
begin execute q; return 'NO ERROR'; exception when others then return sqlerrm; end $$;

do $$
declare
  UA uuid := (select id from auth.users where email = 'kmz-test-a@example.com');
  UB uuid := (select id from auth.users where email = 'kmz-test-b@example.com');
  UC uuid := (select id from auth.users where email = 'kmz-test-c@example.com');
  UD uuid := (select id from auth.users where email = 'kmz-test-d@example.com');
  UE uuid := (select id from auth.users where email = 'kmz-test-e@example.com');
  tm public.teams; t public.team_tasks; a public.task_assignments; p public.task_proofs; m public.team_members;
  TM_ uuid; t1 uuid; t2 uuid; t3 uuid; t4 uuid; t5 uuid; t6 uuid; t7 uuid; t8 uuid; t9 uuid; t10 uuid;
  v int; v2 int; j jsonb; e text; path text; path2 text; ok boolean;
begin
  -- ============================================================ teams, invites, roles
  perform pg_temp.as_user(UA);
  tm := public.create_team('Night Shift Crew'); TM_ := tm.id;
  select * into m from public.team_members where team_id = TM_ and user_id = UA;
  perform pg_temp.chk('create_team: creator is admin, 8-char invite code, 20% default bonus',
    m.role = 'admin' and tm.invite_code ~ '^[A-Z2-9]{8}$' and tm.bonus_pct = 20 and tm.invites_open, tm.invite_code);
  e := pg_temp.err($q$select public.create_team('x')$q$);
  perform pg_temp.chk('team name too short blocked', e like 'Team name%', e);

  perform pg_temp.as_user(UD);
  j := public.peek_invite(lower(tm.invite_code));
  perform pg_temp.chk('peek_invite shows name + size only (case-insensitive code)',
    j->>'name' = 'Night Shift Crew' and (j->>'members')::int = 1 and (j->>'already_member')::boolean = false and j->>'team_id' is null, j::text);
  j := public.peek_invite('ZZZZZZZZ');
  perform pg_temp.chk('peek_invite unknown code -> null', j is null, coalesce(j::text, 'null'));

  perform pg_temp.as_user(UB); perform public.join_team(tm.invite_code);
  perform pg_temp.as_user(UC); perform public.join_team(tm.invite_code); perform public.join_team(tm.invite_code);
  perform pg_temp.as_user(UE); perform public.join_team(' ' || lower(tm.invite_code) || ' ');
  select count(*) into v from public.team_members where team_id = TM_;
  perform pg_temp.chk('B, UC, UE join by code (join twice is a no-op)', v = 4, v::text);
  select count(*) into v from public.team_members where team_id = TM_ and user_id = UC and role = 'member';
  perform pg_temp.chk('joiners get role member', v = 1, v::text);

  perform pg_temp.as_user(UA); perform public.update_team_settings(TM_, null, null, false);
  perform pg_temp.as_user(UD);
  e := pg_temp.err(format('select public.join_team(%L)', tm.invite_code));
  perform pg_temp.chk('closed invites block joining', e = 'This team is not taking new members', e);
  perform pg_temp.chk('closed invites hide the team from peek', public.peek_invite(tm.invite_code) is null, '');
  e := pg_temp.err($q$select public.join_team('NOPE1234')$q$);
  perform pg_temp.chk('bad invite code blocked', e = 'Invite code not found', e);
  perform pg_temp.as_user(UA); perform public.update_team_settings(TM_, null, null, true);

  perform pg_temp.as_user(UC);
  e := pg_temp.err(format('select public.set_member_role(%L, %L, %L)', TM_, UB, 'manager'));
  perform pg_temp.chk('member cannot promote', e like 'Only the team admin%', e);
  e := pg_temp.err(format('select public.update_team_settings(%L, null, 50, null)', TM_));
  perform pg_temp.chk('member cannot change settings', e like 'Only the team admin%', e);
  perform pg_temp.as_user(UA);
  m := public.set_member_role(TM_, UB, 'manager');
  perform pg_temp.chk('admin promotes UB to task manager', m.role = 'manager', m.role);
  e := pg_temp.err(format('select public.set_member_role(%L, %L, %L)', TM_, UA, 'member'));
  perform pg_temp.chk('admin role cannot be changed', e = 'The admin role cannot be changed', e);
  e := pg_temp.err(format('select public.set_member_role(%L, %L, %L)', TM_, UC, 'admin'));
  perform pg_temp.chk('cannot hand out a second admin role', e = 'Role must be manager or member', e);
  perform pg_temp.as_user(UB);
  e := pg_temp.err(format('select public.set_member_role(%L, %L, %L)', TM_, UC, 'manager'));
  perform pg_temp.chk('task manager cannot promote', e like 'Only the team admin%', e);
  e := pg_temp.err(format('select public.remove_member(%L, %L)', TM_, UC));
  perform pg_temp.chk('task manager cannot remove members', e like 'Only the team admin%', e);

  -- ============================================================ assigning
  perform pg_temp.as_user(UC);
  e := pg_temp.err(format($q$select public.create_team_task(%L, 'x', null, now() + interval '1 hour', 0, array[%L]::uuid[])$q$, TM_, UC));
  perform pg_temp.chk('member cannot assign tasks', e like 'Only the admin or a task manager%', e);
  perform pg_temp.as_user(UD);
  e := pg_temp.err(format($q$select public.create_team_task(%L, 'x', null, now() + interval '1 hour', 0, array[%L]::uuid[])$q$, TM_, UD));
  perform pg_temp.chk('non-member cannot assign tasks', e like 'Only the admin or a task manager%', e);
  perform pg_temp.as_user(UB);
  e := pg_temp.err(format($q$select public.create_team_task(%L, 'x', null, now() + interval '1 hour', 0, array[%L]::uuid[])$q$, TM_, UD));
  perform pg_temp.chk('cannot assign a non-member', e = 'Everyone assigned must be in the team', e);
  e := pg_temp.err(format($q$select public.create_team_task(%L, 'x', null, now() + interval '1 hour', 101, array[%L]::uuid[])$q$, TM_, UC));
  perform pg_temp.chk('stake above the member''s Nerve blocked', e like 'Tester c has 100 Nerve, less than the 101 stake', e);
  e := pg_temp.err(format($q$select public.create_team_task(%L, 'x', null, now() + interval '5 minutes', 0, array[%L]::uuid[])$q$, TM_, UC));
  perform pg_temp.chk('deadline < 15 min blocked', e like 'Deadline must be%', e);
  e := pg_temp.err(format($q$select public.create_team_task(%L, 'x', null, now() + interval '31 days', 0, array[%L]::uuid[])$q$, TM_, UC));
  perform pg_temp.chk('deadline > 30 days blocked', e like 'Deadline can be%', e);
  e := pg_temp.err(format($q$select public.create_team_task(%L, 'x', null, now() + interval '1 hour', -1, array[%L]::uuid[])$q$, TM_, UC));
  perform pg_temp.chk('negative stake blocked', e like 'Stake must be%', e);
  e := pg_temp.err(format($q$select public.create_team_task(%L, 'x', null, now() + interval '1 hour', 0, array[]::uuid[])$q$, TM_));
  perform pg_temp.chk('no assignees blocked', e = 'Pick at least one member', e);

  -- t1: manager UB assigns UC + UE, stake 10, no resubmits
  t := public.create_team_task(TM_, 'Restock shelf 4', 'Photo of the full shelf', now() + interval '2 hours', 10, array[UC, UE, UC]);
  t1 := t.id;
  select count(*) into v from public.task_assignments where task_id = t1;
  a := pg_temp.asg(t1, UC);
  perform pg_temp.chk('task manager assigns 2 members (dupes collapsed), staked -> offered, nothing held yet',
    v = 2 and a.status = 'offered' and a.stake_held = 0 and pg_temp.nerve(UC) = 100 and t.max_attempts = 1 and t.bonus_pct = 20,
    format('rows=%s status=%s nerve=%s', v, a.status, pg_temp.nerve(UC)));
  perform pg_temp.chk('each member gets their own task code',
    (select count(distinct code) from public.task_assignments where task_id = t1) >= 1 and a.code ~ '^[A-Z]+-[0-9]{2}$', a.code);

  -- RLS: what each user can see
  perform pg_temp.as_user(UD);
  set local role authenticated;
  select (select count(*) from public.teams where id = TM_) + (select count(*) from public.team_members where team_id = TM_)
       + (select count(*) from public.team_tasks where team_id = TM_) + (select count(*) from public.task_assignments where team_id = TM_)
    into v;
  reset role;
  perform pg_temp.chk('RLS: non-member sees nothing (teams, members, tasks, assignments)', v = 0, v::text);
  perform pg_temp.as_user(UC);
  set local role authenticated;
  select (select count(*) from public.teams where id = TM_)::text || '/' || (select count(*) from public.team_members where team_id = TM_)
       || '/' || (select count(*) from public.team_tasks where team_id = TM_) into e;
  reset role;
  perform pg_temp.chk('RLS: member sees the team, 4 members, the task', e = '1/4/1', e);

  -- accept / decline
  perform pg_temp.as_user(UD);
  e := pg_temp.err(format('select public.respond_team_task(%L, true)', a.id));
  perform pg_temp.chk('non-member cannot accept someone''s task', e = 'Task not found', e);
  perform pg_temp.as_user(UB);
  e := pg_temp.err(format('select public.respond_team_task(%L, true)', a.id));
  perform pg_temp.chk('manager cannot accept on the member''s behalf', e = 'Task not found', e);
  perform pg_temp.as_user(UC);
  a := public.respond_team_task(a.id, true);
  perform pg_temp.chk('stake held on accept (UC 100 -> 90)', a.status = 'active' and a.stake_held = 10 and pg_temp.nerve(UC) = 90,
    format('%s held=%s nerve=%s', a.status, a.stake_held, pg_temp.nerve(UC)));
  perform pg_temp.as_user(UE);
  a := public.respond_team_task((pg_temp.asg(t1, UE)).id, false);
  perform pg_temp.chk('decline: no stake taken, status declined', a.status = 'declined' and pg_temp.nerve(UE) = 100 and a.stake_held = 0, a.status);

  -- storage upload policy
  a := pg_temp.asg(t1, UC);
  perform pg_temp.as_user(UC);
  perform pg_temp.chk('storage: assignee may upload into own folder', public.team_upload_ok(UC::text || '/' || a.id::text || '/x.jpg'), '');
  perform pg_temp.chk('storage: assignee cannot upload into another folder', not public.team_upload_ok(UE::text || '/' || a.id::text || '/x.jpg'), '');
  perform pg_temp.as_user(UD);
  perform pg_temp.chk('storage: non-member cannot upload', not public.team_upload_ok(UD::text || '/' || a.id::text || '/x.jpg'), '');

  -- proof + review
  path := pg_temp.photo(UC, a.id, now());
  p := public.submit_team_proof_internal(UC, a.id, path, 'Done, shelf full');
  a := pg_temp.asg(t1, UC);
  perform pg_temp.chk('proof recorded -> review, attempt 1, note kept, server time',
    a.status = 'review' and a.attempts = 1 and p.attempt_no = 1 and p.note = 'Done, shelf full' and p.review_status = 'pending', a.status);
  perform pg_temp.as_user(UC);
  perform pg_temp.chk('storage: no upload while a proof waits for review', not public.team_upload_ok(UC::text || '/' || a.id::text || '/y.jpg'), '');
  e := pg_temp.err(format('select public.submit_team_proof_internal(%L, %L, %L, null)', UC, a.id, path));
  perform pg_temp.chk('same photo cannot be submitted twice', e = 'This photo was already submitted', e);
  path2 := pg_temp.photo(UC, a.id, now());
  e := pg_temp.err(format('select public.submit_team_proof_internal(%L, %L, %L, null)', UC, a.id, path2));
  perform pg_temp.chk('second proof while one is pending blocked', e = 'A proof is already waiting for review', e);

  perform pg_temp.as_user(UC);
  e := pg_temp.err(format('select public.review_team_proof(%L, true, null)', p.id));
  perform pg_temp.chk('member cannot approve (own proof)', e like 'Only the admin or a task manager%', e);
  perform pg_temp.as_user(UE);
  e := pg_temp.err(format('select public.review_team_proof(%L, true, null)', p.id));
  perform pg_temp.chk('another member cannot approve', e like 'Only the admin or a task manager%', e);
  perform pg_temp.as_user(UD);
  e := pg_temp.err(format('select public.review_team_proof(%L, true, null)', p.id));
  perform pg_temp.chk('non-member cannot approve', e = 'Proof not found', e);

  -- proof visibility
  perform pg_temp.as_user(UE); set local role authenticated;
  select count(*) into v from public.task_proofs where id = p.id; reset role;
  perform pg_temp.as_user(UC); set local role authenticated;
  select count(*) into v2 from public.task_proofs where id = p.id; reset role;
  perform pg_temp.chk('RLS: member sees own proof, another member does not', v2 = 1 and v = 0, format('own=%s other=%s', v2, v));
  perform pg_temp.as_user(UB); set local role authenticated;
  select count(*) into v from public.task_proofs where id = p.id; reset role;
  perform pg_temp.as_user(UD); set local role authenticated;
  select count(*) into v2 from public.task_proofs where id = p.id; reset role;
  perform pg_temp.chk('RLS: task manager sees the proof, non-member does not', v = 1 and v2 = 0, format('mgr=%s non=%s', v, v2));
  perform pg_temp.as_user(UB);
  perform pg_temp.chk('storage: reviewer can read the recorded photo', public.team_photo_readable(path), '');
  perform pg_temp.chk('storage: reviewer cannot read an unrecorded upload', not public.team_photo_readable(path2), '');
  perform pg_temp.as_user(UE);
  perform pg_temp.chk('storage: another member cannot read the photo', not public.team_photo_readable(path), '');
  perform pg_temp.as_user(UD);
  perform pg_temp.chk('storage: non-member cannot read the photo', not public.team_photo_readable(path), '');

  -- AI advisory: reviewers only (column privileges + queue RPC)
  perform pg_temp.as_user(UC); set local role authenticated;
  e := pg_temp.err(format('select ai_verdict from public.task_proofs where id = %L', p.id)); reset role;
  perform pg_temp.chk('member cannot read the AI advisory column', e like 'permission denied%', e);
  e := pg_temp.err(format('select count(*) from public.team_review_queue(%L)', TM_));
  perform pg_temp.chk('member cannot open the reviewer queue', e like 'Only the admin or a task manager%', e);
  perform pg_temp.as_user(UB);
  select count(*), max(q.member), max(q.ai_verdict), max(q.note) into v, e, path2, path
    from public.team_review_queue(TM_) q where q.proof_id = p.id;
  perform pg_temp.chk('reviewer queue: proof with member, note and AI advisory', v = 1 and e = 'Tester c' and path2 = 'pending' and path = 'Done, shelf full', format('%s %s %s', v, e, path2));
  perform pg_temp.as_user(UA);
  j := public.team_inbox();
  perform pg_temp.chk('inbox: admin has 1 proof to review', (j->>'to_review')::int = 1, j::text);
  perform pg_temp.as_user(UB);
  e := pg_temp.err(format('select public.review_team_proof(%L, false, %L)', p.id, ' '));
  perform pg_temp.chk('rejection needs a reason', e = 'A rejection needs a reason', e);
  a := public.review_team_proof(p.id, true, 'Nice');
  select * into m from public.team_members where team_id = TM_ and user_id = UC;
  perform pg_temp.chk('task manager approves: stake + 20% bonus back (90 + 12 = 102), team score +1',
    a.status = 'approved' and a.payout = 12 and pg_temp.nerve(UC) = 102 and m.score = 1,
    format('%s payout=%s nerve=%s score=%s', a.status, a.payout, pg_temp.nerve(UC), m.score));
  e := pg_temp.err(format('select public.review_team_proof(%L, false, %L)', p.id, 'changed my mind'));
  perform pg_temp.chk('a decision is final', e like 'This proof was already reviewed%', e);

  -- ============================================================ resubmits
  perform pg_temp.as_user(UA);
  perform public.update_team_settings(TM_, null, 50, null);
  t := public.create_team_task(TM_, 'Count the till', null, now() + interval '2 hours', 20, array[UC], true, 2); t2 := t.id;
  perform pg_temp.chk('team bonus change applies to new tasks (snapshot 50%)', t.bonus_pct = 50 and t.max_attempts = 2, t.bonus_pct::text);
  perform pg_temp.as_user(UC); a := public.respond_team_task((pg_temp.asg(t2, UC)).id, true);
  perform pg_temp.chk('C accepts t2 (102 -> 82)', pg_temp.nerve(UC) = 82, pg_temp.nerve(UC)::text);
  p := public.submit_team_proof_internal(UC, a.id, pg_temp.photo(UC, a.id, now()), null);
  perform pg_temp.as_user(UA);
  a := public.review_team_proof(p.id, false, 'Code not visible');
  perform pg_temp.chk('reject with resubmits left -> back to active, stake still held', a.status = 'active' and a.attempts = 1 and a.stake_held = 20 and pg_temp.nerve(UC) = 82, a.status);
  perform pg_temp.as_user(UC);
  j := public.team_inbox();
  perform pg_temp.chk('inbox: member has 2 unseen (approval + rejection) + 1 to prove', (j->>'unseen')::int = 2 and (j->>'to_prove')::int = 1, j::text);
  perform public.mark_assignment_seen((pg_temp.asg(t1, UC)).id);
  j := public.team_inbox();
  perform pg_temp.chk('mark seen clears the approval from the badge', (j->>'unseen')::int = 1, j::text);
  set local role authenticated;
  select review_reason into e from public.task_proofs where id = p.id; reset role;
  perform pg_temp.chk('member reads the rejection reason', e = 'Code not visible', e);
  perform pg_temp.chk('storage: upload allowed for attempt 2', public.team_upload_ok(UC::text || '/' || a.id::text || '/z.jpg'), '');
  p := public.submit_team_proof_internal(UC, a.id, pg_temp.photo(UC, a.id, now()), 'take two');
  perform pg_temp.chk('attempt 2 recorded', p.attempt_no = 2, p.attempt_no::text);
  perform pg_temp.as_user(UA);
  a := public.review_team_proof(p.id, false, 'Still not visible');
  perform pg_temp.chk('final rejection (max attempts reached) -> failed, stake lost (UC stays 82)',
    a.status = 'failed' and a.resolved_by = 'rejected' and pg_temp.nerve(UC) = 82 and a.payout = 0, format('%s %s nerve=%s', a.status, a.resolved_by, pg_temp.nerve(UC)));
  perform pg_temp.as_user(UC);
  perform pg_temp.chk('storage: no upload once attempts are used up', not public.team_upload_ok(UC::text || '/' || a.id::text || '/q.jpg'), '');
  e := pg_temp.err(format('select public.submit_team_proof_internal(%L, %L, %L, null)', UC, a.id, pg_temp.photo(UC, a.id, now())));
  perform pg_temp.chk('submit blocked after final rejection', e like 'This task is not open for proof%', e);

  -- t3: resubmits off -> first rejection is final
  perform pg_temp.as_user(UB);
  t := public.create_team_task(TM_, 'Sweep the yard', null, now() + interval '2 hours', 5, array[UE], false, 5); t3 := t.id;
  perform pg_temp.chk('resubmits off forces max_attempts 1', t.max_attempts = 1, t.max_attempts::text);
  perform pg_temp.as_user(UE); a := public.respond_team_task((pg_temp.asg(t3, UE)).id, true);
  p := public.submit_team_proof_internal(UE, a.id, pg_temp.photo(UE, a.id, now()), null);
  perform pg_temp.as_user(UB);
  a := public.review_team_proof(p.id, false, 'Wrong yard');
  perform pg_temp.chk('resubmits off: rejection is final -> failed, UE loses 5 (95)', a.status = 'failed' and pg_temp.nerve(UE) = 95, format('%s nerve=%s', a.status, pg_temp.nerve(UE)));

  -- t4: resubmits on, but the deadline passed before the reject -> final
  t := public.create_team_task(TM_, 'Lock up', null, now() + interval '2 hours', 5, array[UE], true, 3); t4 := t.id;
  perform pg_temp.as_user(UE); a := public.respond_team_task((pg_temp.asg(t4, UE)).id, true);
  p := public.submit_team_proof_internal(UE, a.id, pg_temp.photo(UE, a.id, now()), null);
  update public.team_tasks set deadline = now() - interval '1 minute' where id = t4;
  perform public.team_sweep();
  perform pg_temp.chk('pending proof past the deadline is NOT auto-approved or failed by the sweep',
    (pg_temp.asg(t4, UE)).status = 'review', (pg_temp.asg(t4, UE)).status);
  update public.task_proofs set submitted_at = now() - interval '3 days' where id = p.id;
  perform public.team_sweep();
  perform pg_temp.chk('even 3 days old, still waiting in the queue', (pg_temp.asg(t4, UE)).status = 'review', (pg_temp.asg(t4, UE)).status);
  perform pg_temp.as_user(UB); set local role authenticated;
  select extract(epoch from now() - submitted_at) / 3600 into v from public.task_proofs where team_id = TM_ and review_status = 'pending'; reset role;
  perform pg_temp.chk('reviewer queue shows the proof with its age (~72 h)', v between 71 and 73, v::text);
  a := public.review_team_proof(p.id, false, 'Too late to redo');
  perform pg_temp.chk('reject after the deadline is final even with resubmits on (UE 90)', a.status = 'failed' and pg_temp.nerve(UE) = 90, format('%s nerve=%s', a.status, pg_temp.nerve(UE)));

  -- ============================================================ deadline failures (sweep; pg_cron runs the same function)
  t := public.create_team_task(TM_, 'Night count', null, now() + interval '2 hours', 7, array[UC, UE], false, 1); t5 := t.id;
  perform pg_temp.as_user(UC); perform public.respond_team_task((pg_temp.asg(t5, UC)).id, true);    -- UC 82 -> 75, active
  update public.team_tasks set deadline = now() - interval '1 second' where id = t5;           -- UE never answered
  v := public.team_sweep();
  perform pg_temp.chk('missed deadline: active -> failed (missed), stake lost (UC 75)',
    (pg_temp.asg(t5, UC)).status = 'failed' and (pg_temp.asg(t5, UC)).resolved_by = 'missed' and pg_temp.nerve(UC) = 75,
    format('%s nerve=%s', (pg_temp.asg(t5, UC)).status, pg_temp.nerve(UC)));
  perform pg_temp.chk('unanswered staked task at the deadline -> failed (not_accepted), nothing lost (UE 90)',
    (pg_temp.asg(t5, UE)).status = 'failed' and (pg_temp.asg(t5, UE)).resolved_by = 'not_accepted' and pg_temp.nerve(UE) = 90,
    (pg_temp.asg(t5, UE)).resolved_by);
  perform pg_temp.as_user(UC);
  e := pg_temp.err(format('select public.respond_team_task(%L, true)', (pg_temp.asg(t5, UE)).id));
  perform pg_temp.chk('cannot accept someone else''s task', e = 'Task not found', e);

  -- upload grace: photo stamped before the deadline but never recorded
  perform pg_temp.as_user(UB);
  t := public.create_team_task(TM_, 'Grace test', null, now() + interval '2 hours', 0, array[UC], false, 1); t6 := t.id;
  a := pg_temp.asg(t6, UC);
  perform pg_temp.chk('stake 0 task is active straight away (no accept step)', a.status = 'active' and a.stake_held = 0, a.status);
  path := pg_temp.photo(UC, a.id, now() - interval '3 minutes');
  update public.team_tasks set deadline = now() - interval '1 minute' where id = t6;
  perform public.team_sweep();
  perform pg_temp.chk('grace: unrecorded upload stamped before the deadline waits (still active)', (pg_temp.asg(t6, UC)).status = 'active', (pg_temp.asg(t6, UC)).status);
  update public.team_tasks set deadline = now() - interval '11 minutes' where id = t6;
  update storage.objects set created_at = now() - interval '12 minutes' where name = path and bucket_id = 'team-proofs';
  perform public.team_sweep();
  select * into p from public.task_proofs where storage_path = path;
  perform pg_temp.chk('grace: after 10 min the sweep records it for review (AI not checked)',
    (pg_temp.asg(t6, UC)).status = 'review' and p.ai_verdict = 'none' and p.review_status = 'pending', (pg_temp.asg(t6, UC)).status);
  perform pg_temp.as_user(UA);
  a := public.review_team_proof(p.id, true, null);
  select score into v from public.team_members where team_id = TM_ and user_id = UC;
  perform pg_temp.chk('stake 0 approve: payout 0, score +1 (UC score 2, Nerve 75)', a.status = 'approved' and a.payout = 0 and v = 2 and pg_temp.nerve(UC) = 75, format('payout=%s score=%s', a.payout, v));

  -- proof after the deadline
  perform pg_temp.as_user(UB);
  t := public.create_team_task(TM_, 'Late photo', null, now() + interval '2 hours', 0, array[UE], false, 1); t7 := t.id;
  a := pg_temp.asg(t7, UE);
  path := pg_temp.photo(UE, a.id, now() + interval '3 hours');
  e := pg_temp.err(format('select public.submit_team_proof_internal(%L, %L, %L, null)', UE, a.id, path));
  perform pg_temp.chk('photo stamped after the deadline refused', e = 'Proof arrived after the deadline', e);
  e := pg_temp.err(format('select public.submit_team_proof_internal(%L, %L, %L, null)', UC, a.id, path));
  perform pg_temp.chk('someone else cannot submit for the assignee', e = 'Task not found', e);

  -- self-review: admin assigns the manager; the manager cannot judge their own proof, the admin can
  perform pg_temp.as_user(UA);
  t := public.create_team_task(TM_, 'Manager task', null, now() + interval '2 hours', 10, array[UB], false, 1); t8 := t.id;
  perform pg_temp.as_user(UB); a := public.respond_team_task((pg_temp.asg(t8, UB)).id, true);
  p := public.submit_team_proof_internal(UB, a.id, pg_temp.photo(UB, a.id, now()), null);
  e := pg_temp.err(format('select public.review_team_proof(%L, true, null)', p.id));
  perform pg_temp.chk('reviewer cannot approve their own proof', e = 'You cannot review your own proof', e);
  perform pg_temp.as_user(UA);
  a := public.review_team_proof(p.id, true, null);
  perform pg_temp.chk('admin approves the manager (90 + 5 = 105 at 50%)', a.status = 'approved' and pg_temp.nerve(UB) = 105, pg_temp.nerve(UB)::text);

  -- cancel: refunds held stakes and voids pending proofs
  perform pg_temp.as_user(UB);
  t := public.create_team_task(TM_, 'Cancelled job', null, now() + interval '2 hours', 10, array[UC, UE], false, 1); t9 := t.id;
  perform pg_temp.as_user(UC); a := public.respond_team_task((pg_temp.asg(t9, UC)).id, true);
  p := public.submit_team_proof_internal(UC, a.id, pg_temp.photo(UC, a.id, now()), null);
  perform pg_temp.as_user(UE); perform public.respond_team_task((pg_temp.asg(t9, UE)).id, true);
  perform pg_temp.chk('both held (UC 65, UE 80)', pg_temp.nerve(UC) = 65 and pg_temp.nerve(UE) = 80, format('%s %s', pg_temp.nerve(UC), pg_temp.nerve(UE)));
  e := pg_temp.err(format('select public.cancel_team_task(%L)', t9));
  perform pg_temp.chk('member cannot cancel a task', e like 'Only the admin or a task manager%', e);
  perform pg_temp.as_user(UB);
  v := public.cancel_team_task(t9);
  perform pg_temp.chk('cancel refunds both stakes (UC 75, UE 90), voids the pending proof',
    v = 2 and pg_temp.nerve(UC) = 75 and pg_temp.nerve(UE) = 90 and (select review_status from public.task_proofs where id = p.id) = 'void'
    and (pg_temp.asg(t9, UC)).status = 'cancelled', format('n=%s UC=%s UE=%s', v, pg_temp.nerve(UC), pg_temp.nerve(UE)));

  -- remove member: open staked work refunded, then they see nothing
  t := public.create_team_task(TM_, 'Before removal', null, now() + interval '2 hours', 15, array[UE], false, 1); t10 := t.id;
  perform pg_temp.as_user(UE); perform public.respond_team_task((pg_temp.asg(t10, UE)).id, true);
  perform pg_temp.chk('E holds 15 (75)', pg_temp.nerve(UE) = 75, pg_temp.nerve(UE)::text);
  perform pg_temp.as_user(UA);
  e := pg_temp.err(format('select public.remove_member(%L, %L)', TM_, UA));
  perform pg_temp.chk('admin cannot remove themselves', e = 'The admin cannot be removed', e);

  -- ============================================================ dashboard + export (before removing UE)
  perform pg_temp.as_user(UC);
  select string_agg(format('%s:%s/%s/%s/%s', s.display_name, s.score, s.completed, s.failed, s.pending), ' ' order by s.display_name) into e
    from public.team_member_stats(TM_) s;
  perform pg_temp.chk('dashboard counts (score/completed/failed/pending) per member',
    e = 'Tester a:0/0/0/0 Tester b:1/1/0/0 Tester c:2/2/2/0 Tester e:0/0/3/2', e);
  e := pg_temp.err(format('select count(*) from public.team_export_rows(%L)', TM_));
  perform pg_temp.chk('member cannot export', e like 'Only the admin or a task manager%', e);
  perform pg_temp.as_user(UD);
  e := pg_temp.err(format('select count(*) from public.team_export_rows(%L)', TM_));
  perform pg_temp.chk('non-member cannot export', e like 'Only the admin or a task manager%', e);
  select count(*) into v from public.team_member_stats(TM_);
  perform pg_temp.chk('non-member gets no dashboard rows', v = 0, v::text);
  -- CSV export rows: one per task x member, with the right outcome, payout and last review reason
  perform pg_temp.as_user(UB);
  select count(*) into v from public.team_export_rows(TM_);
  perform pg_temp.chk('CSV export: one row per task x member (13 rows)', v = 13, v::text);
  select string_agg(format('%s|%s|%s|%s|%s', x.task_title, x.member, x.status, coalesce(x.payout::text, '-'), coalesce(x.last_review_reason, '-')), ' ; '
                    order by x.task_title, x.member) into e from public.team_export_rows(TM_) x;
  perform pg_temp.chk('CSV export: outcomes, payouts and last review reasons are right', e =
    'Before removal|Tester e|active|-|- ; Cancelled job|Tester c|cancelled|10|- ; Cancelled job|Tester e|cancelled|10|- ; '
    'Count the till|Tester c|failed|0|Still not visible ; Grace test|Tester c|approved|0|- ; Late photo|Tester e|active|-|- ; '
    'Lock up|Tester e|failed|0|Too late to redo ; Manager task|Tester b|approved|15|- ; Night count|Tester c|failed|0|- ; '
    'Night count|Tester e|failed|0|- ; Restock shelf 4|Tester c|approved|12|Nice ; Restock shelf 4|Tester e|declined|0|- ; '
    'Sweep the yard|Tester e|failed|0|Wrong yard', e);

  -- RLS: no direct writes, no internal functions
  perform pg_temp.as_user(UC);
  set local role authenticated;
  e := pg_temp.err(format('update public.team_members set score = 99 where team_id = %L and user_id = %L', TM_, UC));
  e := e || ' | ' || pg_temp.err(format('update public.task_assignments set status = %L where team_id = %L', 'approved', TM_));
  e := e || ' | ' || pg_temp.err(format('insert into public.team_members(team_id, user_id, role) values (%L, %L, %L)', TM_, UD, 'admin'));
  e := e || ' | ' || pg_temp.err(format('delete from public.task_proofs where team_id = %L', TM_));
  e := e || ' | ' || pg_temp.err(format('select public._ta_approve(%L, %L, %L, null)', (pg_temp.asg(t10, UE)).id, gen_random_uuid(), UC));
  e := e || ' | ' || pg_temp.err('select public.team_sweep()');
  e := e || ' | ' || pg_temp.err(format('select public.submit_team_proof_internal(%L, %L, %L, null)', UC, (pg_temp.asg(t10, UE)).id, 'x'));
  e := e || ' | ' || pg_temp.err(format('select public.set_team_proof_ai(%L, %L, %L)', gen_random_uuid(), 'pass', 'x'));
  reset role;
  perform pg_temp.chk('RLS: clients cannot write team tables or call internals (8 refusals)',
    (length(e) - length(replace(e, 'permission denied', ''))) / length('permission denied') = 8, e);

  -- remove member
  perform pg_temp.as_user(UA);
  v := public.remove_member(TM_, UE);
  perform pg_temp.chk('admin removes UE: 2 open tasks cancelled, held 15 refunded (90)',
    v = 2 and pg_temp.nerve(UE) = 90 and (pg_temp.asg(t10, UE)).resolved_by = 'removed', format('n=%s nerve=%s', v, pg_temp.nerve(UE)));
  perform pg_temp.as_user(UE);
  set local role authenticated;
  select (select count(*) from public.teams where id = TM_) + (select count(*) from public.task_assignments where team_id = TM_)
       + (select count(*) from public.task_proofs where team_id = TM_) into v;
  reset role;
  perform pg_temp.chk('removed member sees nothing of the team any more (incl. own proofs)', v = 0, v::text);
  perform pg_temp.chk('removed member: inbox empty', (public.team_inbox()->>'to_prove')::int = 0, public.team_inbox()::text);

  -- leave team: open staked work is forfeited
  perform pg_temp.as_user(UB);
  t := public.create_team_task(TM_, 'Leave test', null, now() + interval '2 hours', 5, array[UC], false, 1);
  perform pg_temp.as_user(UC); a := public.respond_team_task((pg_temp.asg(t.id, UC)).id, true);
  perform pg_temp.chk('C holds 5 (70)', pg_temp.nerve(UC) = 70, pg_temp.nerve(UC)::text);
  v := public.leave_team(TM_);
  perform pg_temp.chk('member leaves: open staked task failed (left), stake lost, membership gone',
    v = 1 and (pg_temp.asg(t.id, UC)).status = 'failed' and (pg_temp.asg(t.id, UC)).resolved_by = 'left' and pg_temp.nerve(UC) = 70
    and not exists (select 1 from public.team_members where team_id = TM_ and user_id = UC), format('n=%s', v));
  perform pg_temp.as_user(UA);
  e := pg_temp.err(format('select public.leave_team(%L)', TM_));
  perform pg_temp.chk('admin cannot leave', e = 'The admin cannot leave the team', e);
  perform pg_temp.as_user(UD);
  j := public.team_inbox();
  perform pg_temp.chk('non-member inbox is all zeros', j = '{"unseen": 0, "to_prove": 0, "to_answer": 0, "to_review": 0}'::jsonb, j::text);
  perform pg_temp.chk('Nerve never negative anywhere', not exists (select 1 from public.profiles where nerve < 0), '');
end $$;

select n, test, ok, left(detail, 300) as detail from t_results order by n;
