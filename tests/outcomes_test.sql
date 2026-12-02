-- KAMIKAZE outcome-function tests. Needs two users: kmz-test-a@example.com, kmz-test-b@example.com.
-- Runs as postgres, impersonating users through request.jwt.claims; RLS checked with SET ROLE authenticated.
-- reset test users' state so the test is repeatable
select set_config('storage.allow_delete_query', 'true', false);
delete from storage.objects where bucket_id = 'proofs' and owner_id in
  (select id::text from auth.users where email in ('kmz-test-a@example.com','kmz-test-b@example.com'));
delete from public.fuses where user_id in (select id from auth.users where email in ('kmz-test-a@example.com','kmz-test-b@example.com'));
update public.profiles set nerve = 100, streak = 0, best_streak = 0
 where id in (select id from auth.users where email in ('kmz-test-a@example.com','kmz-test-b@example.com'));

create temp table if not exists t_results(n serial, test text, ok boolean, detail text);
truncate t_results;

create or replace function pg_temp.as_user(u uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, false);
$$;
create or replace function pg_temp.fake_photo(u uuid, f uuid, at timestamptz) returns text language plpgsql as $$
declare p text := u::text || '/' || f::text || '/' || gen_random_uuid()::text || '.jpg';
begin
  insert into storage.objects(bucket_id, name, owner_id, created_at, metadata)
  values ('proofs', p, u::text, at, '{"mimetype":"image/jpeg","size":1}');
  return p;
end $$;

do $$
declare
  A uuid := (select id from auth.users where email = 'kmz-test-a@example.com');
  B uuid := (select id from auth.users where email = 'kmz-test-b@example.com');
  f public.fuses; p public.proofs; pr public.profiles; ok boolean; msg text; v int; j jsonb;
  f1 uuid; f2 uuid; f3 uuid; f4 uuid; f5 uuid; f6 uuid; path text;
begin
  -- 1 profiles on sign-up
  select * into pr from public.profiles where id = A;
  insert into t_results(test, ok, detail) values ('signup creates profile nerve 100 streak 0',
    pr.nerve = 100 and pr.streak = 0 and pr.display_name = 'Tester a', format('%s/%s/%s', pr.nerve, pr.streak, pr.display_name));

  perform pg_temp.as_user(A);
  -- 2 light
  f := public.light_fuse('Run 5km', now() + interval '1 hour', 20, null, null); f1 := f.id;
  select nerve into v from public.profiles where id = A;
  insert into t_results(test, ok, detail) values ('light fuse holds stake + makes code',
    v = 80 and f.code ~ '^[A-Z]+-[0-9]{2}$' and f.status = 'active', format('nerve=%s code=%s', v, f.code));

  -- 3 validation
  begin perform public.light_fuse('x', now() + interval '1 hour', 500); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm like 'Stake%more than your Nerve%'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('stake above balance rejected', ok, msg);
  begin perform public.light_fuse('x', now() + interval '1 hour', 3); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('stake below 5 rejected', ok, msg);
  begin perform public.light_fuse('x', now() + interval '5 minutes', 10); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('deadline < 15 min rejected', ok, msg);
  begin perform public.light_fuse('x', now() + interval '8 days', 10); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('deadline > 7 days rejected', ok, msg);
  begin perform public.light_fuse('x', now() + interval '1 hour', 10, null, 'kmz-test-a@example.com'); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('self as witness rejected', ok, msg);

  -- 4 AI pass: stake 20 back + bonus 4, streak 1
  path := pg_temp.fake_photo(A, f1, now());
  p := public.submit_proof_internal(A, f1, path);
  f := public.apply_ai_verdict(p.id, 'pass', 'test');
  select * into pr from public.profiles where id = A;
  insert into t_results(test, ok, detail) values ('AI pass: stake + 20% bonus, streak +1',
    f.status = 'survived' and pr.nerve = 104 and pr.streak = 1 and f.reward = 24, format('status=%s nerve=%s streak=%s', f.status, pr.nerve, pr.streak));

  -- 5 unchecked path
  f := public.light_fuse('Read 20 pages', now() + interval '1 hour', 10); f2 := f.id;
  path := pg_temp.fake_photo(A, f2, now());
  p := public.submit_proof_internal(A, f2, path);
  perform public.apply_ai_verdict(p.id, 'fail', 'test');
  begin perform public.finish_unchecked(f2); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('finish unchecked refused after an AI fail', ok, msg);
  path := pg_temp.fake_photo(A, f2, now());
  p := public.submit_proof_internal(A, f2, path);
  perform public.apply_ai_verdict(p.id, 'unavailable', 'AI check unavailable');
  f := public.finish_unchecked(f2);
  select * into pr from public.profiles where id = A;
  insert into t_results(test, ok, detail) values ('unchecked: stake back, no bonus, streak unchanged',
    f.status = 'unchecked' and pr.nerve = 104 and pr.streak = 1, format('status=%s nerve=%s streak=%s', f.status, pr.nerve, pr.streak));

  -- 6 burn via cron function
  f := public.light_fuse('Clean room', now() + interval '1 hour', 10, 'I owe the group a pizza'); f3 := f.id;
  update public.fuses set deadline = now() - interval '11 minutes' where id = f3;
  perform pg_temp.as_user(B);  -- burn_expired is global, caller irrelevant
  v := public.burn_expired();
  select * into f from public.fuses where id = f3;
  select * into pr from public.profiles where id = A;
  insert into t_results(test, ok, detail) values ('burn: stake lost, streak 0, forfeit public',
    f.status = 'burned' and pr.nerve = 94 and pr.streak = 0 and v >= 1, format('burned=%s status=%s nerve=%s streak=%s', v, f.status, pr.nerve, pr.streak));
  j := public.get_public_profile(A);
  insert into t_results(test, ok, detail) values ('public profile shows burned forfeit',
    j->'forfeits'->0->>'forfeit_note' = 'I owe the group a pizza' and (j->>'burned')::int = 1, j::text);

  -- 7 witness approve
  perform pg_temp.as_user(A);
  f := public.light_fuse('Gym session', now() + interval '1 hour', 10, null, 'KMZ-TEST-B@example.com'); f4 := f.id;
  insert into t_results(test, ok, detail) values ('witness by email resolves', f.witness_id = B, coalesce(f.witness_id::text, 'null'));
  path := pg_temp.fake_photo(A, f4, now());
  p := public.submit_proof_internal(A, f4, path);
  perform public.apply_ai_verdict(p.id, 'fail', 'code not visible');
  f := public.send_to_witness(p.id);
  begin perform public.witness_review(p.id, true); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('owner cannot approve own proof', ok, msg);
  perform pg_temp.as_user(B);
  f := public.witness_review(p.id, true, 'Saw it');
  select * into pr from public.profiles where id = A;
  insert into t_results(test, ok, detail) values ('witness approve: stake + bonus, streak +1',
    f.status = 'survived' and f.resolved_by = 'witness' and pr.nerve = 96 and pr.streak = 1, format('status=%s nerve=%s streak=%s', f.status, pr.nerve, pr.streak));

  -- 8 witness reject (before deadline -> fuse back to active)
  perform pg_temp.as_user(A);
  f := public.light_fuse('Write essay', now() + interval '1 hour', 10, null, 'kmz-test-b@example.com'); f5 := f.id;
  path := pg_temp.fake_photo(A, f5, now());
  p := public.submit_proof_internal(A, f5, path);
  perform public.apply_ai_verdict(p.id, 'unavailable', 'AI check unavailable');
  begin perform public.finish_unchecked(f5); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('finish unchecked refused when a witness exists', ok, msg);
  perform public.send_to_witness(p.id);
  perform pg_temp.as_user(B);
  f := public.witness_review(p.id, false, 'Not convinced');
  select * into pr from public.profiles where id = A;
  insert into t_results(test, ok, detail) values ('witness reject: fuse stays live, no payout',
    f.status = 'active' and pr.nerve = 86, format('status=%s nerve=%s', f.status, pr.nerve));

  -- 9 max 5 attempts
  for i in 1..4 loop
    path := pg_temp.fake_photo(A, f5, now());
    p := public.submit_proof_internal(A, f5, path);
    perform public.apply_ai_verdict(p.id, 'fail', 'x');
  end loop;
  begin path := pg_temp.fake_photo(A, f5, now()); perform public.submit_proof_internal(A, f5, path); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'No proof attempts left'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('6th proof attempt refused', ok, msg);

  -- 10 proof uploaded after deadline refused; other user's fuse refused
  perform pg_temp.as_user(A);
  f := public.light_fuse('Late one', now() + interval '1 hour', 5); f6 := f.id;
  begin path := pg_temp.fake_photo(A, f6, now() + interval '2 hours'); perform public.submit_proof_internal(A, f6, path); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'Proof arrived after the deadline'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('proof timed after deadline refused', ok, msg);
  begin path := pg_temp.fake_photo(B, f6, now()); perform public.submit_proof_internal(B, f6, path); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('proof for another user''s fuse refused', ok, msg);

  -- 11 grace window: proof submitted just before deadline protects for 10 minutes
  path := pg_temp.fake_photo(A, f6, now() - interval '3 minutes');
  update public.fuses set deadline = now() - interval '1 minute' where id = f6;
  p := public.submit_proof_internal(A, f6, path);   -- ai still pending
  perform public.burn_expired();
  select * into f from public.fuses where id = f6;
  insert into t_results(test, ok, detail) values ('last-minute proof gets grace (not burned yet)', f.status = 'active', f.status);
  update public.fuses set deadline = now() - interval '11 minutes' where id = f6;
  perform public.burn_expired();
  select * into f from public.fuses where id = f6;
  insert into t_results(test, ok, detail) values ('grace ends at deadline + 10 min', f.status = 'burned', f.status);

  -- 12 nerve never below 0
  select nerve into v from public.profiles where id = A;
  begin perform public.light_fuse('All in', now() + interval '1 hour', v + 1); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('stake = balance+1 rejected', ok, msg);
  f := public.light_fuse('All in', now() + interval '1 hour', v);
  select nerve into v from public.profiles where id = A;
  insert into t_results(test, ok, detail) values ('all-in stake leaves exactly 0', v = 0, v::text);
  update public.fuses set deadline = now() - interval '11 minutes' where id = f.id;
  perform public.burn_expired();
  select nerve into v from public.profiles where id = A;
  insert into t_results(test, ok, detail) values ('burn at 0 nerve stays 0', v = 0, v::text);

  -- 13 RLS as role authenticated, user B
  perform pg_temp.as_user(B);
  set local role authenticated;
  select count(*) into v from public.fuses where user_id = A and witness_id is distinct from B;
  msg := v::text;
  begin update public.profiles set nerve = 9999 where id = B; ok := false;
  exception when others then ok := true; msg := msg || ' | ' || sqlerrm; end;
  begin insert into public.fuses(user_id,title,deadline,stake,code) values (B,'x',now()+interval '1h',5,'X-00'); ok := ok and false;
  exception when others then msg := msg || ' | ' || sqlerrm; end;
  begin perform public.burn_expired(); ok := ok and false;
  exception when others then msg := msg || ' | ' || sqlerrm; end;
  begin perform public.apply_ai_verdict(gen_random_uuid(), 'pass', 'x'); ok := ok and false;
  exception when others then msg := msg || ' | ' || sqlerrm; end;
  reset role;
  insert into t_results(test, ok, detail) values ('RLS: B sees 0 of A''s private fuses, cannot write tables or call internal fns',
    ok and split_part(msg, ' | ', 1) = '0', msg);
end $$;

select n, test, ok, left(detail, 160) as detail from t_results order by n;
