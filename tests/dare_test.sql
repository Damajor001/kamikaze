-- KAMIKAZE Stage 2 Dare tests. Needs kmz-test-a/b/c@example.com (tests/create_test_users.sh).
-- Runs as postgres, impersonating users through request.jwt.claims; RLS checked with SET ROLE authenticated.
select set_config('storage.allow_delete_query', 'true', false);
delete from storage.objects where bucket_id in ('proofs','dare-proofs') and owner_id in
  (select id::text from auth.users where email like 'kmz-test-%@example.com');
delete from public.dares where challenger_id in (select id from auth.users where email like 'kmz-test-%@example.com');
delete from public.fuses where user_id in (select id from auth.users where email like 'kmz-test-%@example.com');
update public.profiles set nerve = 100, streak = 0, best_streak = 0, dares_survived = 0, kia = 0
 where id in (select id from auth.users where email like 'kmz-test-%@example.com');

create temp table if not exists t_results(n serial, test text, ok boolean, detail text);
truncate t_results;

create or replace function pg_temp.as_user(u uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, false);
$$;
create or replace function pg_temp.fake_photo(u uuid, d uuid, at timestamptz) returns text language plpgsql as $$
declare p text := u::text || '/' || d::text || '/' || gen_random_uuid()::text || '.jpg';
begin
  insert into storage.objects(bucket_id, name, owner_id, created_at, metadata)
  values ('dare-proofs', p, u::text, at, '{"mimetype":"image/jpeg","size":1}');
  return p;
end $$;
create or replace function pg_temp.nerve(u uuid) returns int language sql as $$ select nerve from public.profiles where id = u $$;

do $$
declare
  A uuid := (select id from auth.users where email = 'kmz-test-a@example.com');
  B uuid := (select id from auth.users where email = 'kmz-test-b@example.com');
  C uuid := (select id from auth.users where email = 'kmz-test-c@example.com');
  d public.dares; pr public.profiles; ok boolean; msg text; v int; j jsonb; path text; path2 text;
  d1 uuid; d2 uuid; d3 uuid; d4 uuid; d5 uuid; d6 uuid; d7 uuid; d8 uuid;
begin
  perform pg_temp.as_user(A);
  -- find players
  select count(*) into v from public.find_players('Tester');
  insert into t_results(test, ok, detail) values ('find_players by name excludes self', v = 2, v::text);
  select count(*) into v from public.find_players('KMZ-TEST-B@example.com') f where f.id = B;
  insert into t_results(test, ok, detail) values ('find_players by exact email', v = 1, v::text);

  -- validation
  begin perform public.send_dare(A, 'x', now() + interval '1 hour', 10, 10); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'You cannot dare yourself'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('self-dare blocked', ok, msg);
  begin perform public.send_dare(B, 'x', now() + interval '1 hour', 101, 10); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm like 'Stake (101) is more than your Nerve%'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('over-balance challenger stake blocked', ok, msg);
  begin perform public.send_dare(B, 'x', now() + interval '1 hour', 10, 101); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm like 'Their stake (101)%'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('target stake above target balance blocked at send', ok, msg);
  begin perform public.send_dare(B, 'x', now() + interval '5 minutes', 10, 10); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('deadline < 15 min blocked', ok, msg);
  begin perform public.send_dare(B, 'x', now() + interval '8 days', 10, 10); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('deadline > 7 days blocked', ok, msg);
  begin perform public.send_dare(B, 'x', now() + interval '1 hour', 4, 10); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('stake below 5 blocked', ok, msg);
  select nerve into v from public.profiles where id = A;
  insert into t_results(test, ok, detail) values ('failed sends hold nothing', v = 100, v::text);

  -- 1 send + decline
  d := public.send_dare(B, 'Do 30 pushups', now() + interval '1 hour', 10, 15); d1 := d.id;
  insert into t_results(test, ok, detail) values ('send holds challenger stake, makes code, pending',
    pg_temp.nerve(A) = 90 and d.code ~ '^[A-Z]+-[0-9]{2}$' and d.status = 'pending', format('nerve=%s code=%s', pg_temp.nerve(A), d.code));
  perform pg_temp.as_user(C);
  begin perform public.respond_dare(d1, true); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'Dare not found'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('third party cannot accept', ok, msg);
  perform pg_temp.as_user(A);
  begin perform public.respond_dare(d1, true); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('challenger cannot accept own dare', ok, msg);
  perform pg_temp.as_user(B);
  j := public.dare_inbox();
  insert into t_results(test, ok, detail) values ('inbox: target sees 1 incoming, badge 1',
    (j->>'incoming')::int = 1 and (j->>'badge')::int = 1, j::text);
  d := public.respond_dare(d1, false);
  insert into t_results(test, ok, detail) values ('decline refunds challenger',
    d.status = 'declined' and pg_temp.nerve(A) = 100 and pg_temp.nerve(B) = 100, format('%s A=%s B=%s', d.status, pg_temp.nerve(A), pg_temp.nerve(B)));
  begin perform public.respond_dare(d1, true); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm like 'This dare is no longer open%'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('cannot accept after declining', ok, msg);
  perform pg_temp.as_user(A);
  j := public.dare_inbox();
  insert into t_results(test, ok, detail) values ('inbox: challenger gets unseen result', (j->>'unseen')::int = 1, j::text);
  perform public.mark_dare_seen(d1);
  j := public.dare_inbox();
  insert into t_results(test, ok, detail) values ('mark seen clears badge', (j->>'badge')::int = 0, j::text);

  -- 2 expire unanswered
  d := public.send_dare(B, 'Cold shower', now() + interval '1 hour', 20, 10); d2 := d.id;
  update public.dares set deadline = now() - interval '1 second' where id = d2;
  perform pg_temp.as_user(B);
  begin perform public.respond_dare(d2, true); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'This dare has expired'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('accept after deadline blocked', ok, msg);
  v := public.dare_sweep();
  select * into d from public.dares where id = d2;
  insert into t_results(test, ok, detail) values ('expire unanswered refunds challenger',
    d.status = 'expired' and d.resolved_by = 'expired' and pg_temp.nerve(A) = 100, format('%s A=%s swept=%s', d.status, pg_temp.nerve(A), v));

  -- 3 accept -> proof -> approve
  perform pg_temp.as_user(A);
  d := public.send_dare(B, 'Run 2km', now() + interval '1 hour', 10, 20); d3 := d.id;
  perform pg_temp.as_user(B);
  d := public.respond_dare(d3, true);
  insert into t_results(test, ok, detail) values ('accept holds target stake',
    d.status = 'accepted' and pg_temp.nerve(B) = 80 and pg_temp.nerve(A) = 90, format('%s A=%s B=%s', d.status, pg_temp.nerve(A), pg_temp.nerve(B)));
  perform pg_temp.as_user(A);
  begin perform public.review_dare(d3, true, null); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm like 'Nothing to review%'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('challenger cannot approve before proof', ok, msg);
  -- proof for another user's dare refused
  begin path := pg_temp.fake_photo(C, d3, now()); perform public.submit_dare_proof_internal(C, d3, path); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'Dare not found'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('proof by a non-target refused', ok, msg);
  path := pg_temp.fake_photo(B, d3, now() - interval '1 second');
  d := public.submit_dare_proof_internal(B, d3, path);
  insert into t_results(test, ok, detail) values ('proof recorded -> review, AI pending (advisory)',
    d.status = 'review' and d.proof_path = path and d.ai_verdict = 'pending', format('%s %s', d.status, d.ai_verdict));
  path2 := pg_temp.fake_photo(B, d3, now());
  begin perform public.submit_dare_proof_internal(B, d3, path2); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm like 'Proof already submitted%'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('second submission blocked', ok, msg);
  d := public.set_dare_ai(d3, 'fail', 'Code not visible');
  insert into t_results(test, ok, detail) values ('AI fail is advisory: dare stays in review',
    d.status = 'review' and d.ai_verdict = 'fail', d.status);
  perform pg_temp.as_user(B);
  begin perform public.review_dare(d3, true, null); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'Only the challenger can judge this proof'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('target cannot approve own proof', ok, msg);
  perform pg_temp.as_user(C);
  begin perform public.review_dare(d3, true, null); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'Dare not found'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('third party cannot review', ok, msg);
  perform pg_temp.as_user(A);
  j := public.dare_inbox();
  insert into t_results(test, ok, detail) values ('inbox: challenger has 1 to review', (j->>'to_review')::int = 1, j::text);
  d := public.review_dare(d3, true, 'Clean');
  select * into pr from public.profiles where id = B;
  insert into t_results(test, ok, detail) values ('approve: target gets both stakes, streak +1, survived +1',
    d.status = 'survived' and d.resolved_by = 'approved' and d.winner_id = B and d.payout = 30
    and pr.nerve = 110 and pr.streak = 1 and pr.best_streak = 1 and pr.dares_survived = 1 and pg_temp.nerve(A) = 90,
    format('%s B=%s streak=%s survived=%s A=%s', d.status, pr.nerve, pr.streak, pr.dares_survived, pg_temp.nerve(A)));
  begin perform public.review_dare(d3, false, 'changed my mind'); ok := false; msg := 'accepted';
  exception when others then ok := true; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('decision is final (no re-review)', ok, msg);

  -- 4 reject needs a reason -> KIA
  d := public.send_dare(B, 'Eat a raw onion', now() + interval '1 hour', 10, 10); d4 := d.id;
  perform pg_temp.as_user(B); perform public.respond_dare(d4, true);
  path := pg_temp.fake_photo(B, d4, now());
  perform public.submit_dare_proof_internal(B, d4, path);
  perform pg_temp.as_user(A);
  begin perform public.review_dare(d4, false, '  '); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'A rejection needs a reason'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('reject without a reason blocked', ok, msg);
  begin perform public.review_dare(d4, false, null); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'A rejection needs a reason'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('reject with null reason blocked', ok, msg);
  d := public.review_dare(d4, false, 'That is a shallot');
  select * into pr from public.profiles where id = B;
  insert into t_results(test, ok, detail) values ('reject: KIA, challenger gets both stakes, KIA +1',
    d.status = 'kia' and d.resolved_by = 'rejected' and d.review_note = 'That is a shallot' and d.winner_id = A
    and pg_temp.nerve(A) = 100 and pr.nerve = 100 and pr.kia = 1 and pr.streak = 1,
    format('%s A=%s B=%s kia=%s streak=%s', d.status, pg_temp.nerve(A), pr.nerve, pr.kia, pr.streak));

  -- 5 24h auto-approve
  d := public.send_dare(B, 'Read a chapter', now() + interval '1 hour', 5, 5); d5 := d.id;
  perform pg_temp.as_user(B); perform public.respond_dare(d5, true);
  path := pg_temp.fake_photo(B, d5, now());
  perform public.submit_dare_proof_internal(B, d5, path);
  update public.dares set submitted_at = now() - interval '23 hours 59 minutes' where id = d5;
  perform public.dare_sweep();
  select * into d from public.dares where id = d5;
  insert into t_results(test, ok, detail) values ('no auto-approve before 24 h', d.status = 'review', d.status);
  update public.dares set submitted_at = now() - interval '24 hours 1 minute', deadline = now() - interval '23 hours' where id = d5;
  perform public.dare_sweep();
  select * into d from public.dares where id = d5;
  select * into pr from public.profiles where id = B;
  insert into t_results(test, ok, detail) values ('24h unreviewed -> auto-approved (paid, streak, survived)',
    d.status = 'survived' and d.resolved_by = 'auto_approved' and pr.nerve = 105 and pr.dares_survived = 2 and pr.streak = 2,
    format('%s %s B=%s survived=%s', d.status, d.resolved_by, pr.nerve, pr.dares_survived));

  -- 6 accepted, no proof before deadline -> KIA
  perform pg_temp.as_user(C);
  d := public.send_dare(B, 'Sing in public', now() + interval '1 hour', 10, 10); d6 := d.id;
  perform pg_temp.as_user(B); perform public.respond_dare(d6, true);
  update public.dares set deadline = now() - interval '1 second' where id = d6;
  perform public.sweep_my_dares();
  select * into d from public.dares where id = d6;
  select * into pr from public.profiles where id = B;
  insert into t_results(test, ok, detail) values ('no proof before deadline -> KIA (lazy sweep), challenger paid',
    d.status = 'kia' and d.resolved_by = 'no_proof' and pg_temp.nerve(C) = 110 and pr.kia = 2,
    format('%s %s C=%s kia=%s', d.status, d.resolved_by, pg_temp.nerve(C), pr.kia));

  -- 7 grace: photo stamped before deadline but never recorded
  perform pg_temp.as_user(C);
  d := public.send_dare(B, 'Plank 2 min', now() + interval '1 hour', 5, 5); d7 := d.id;
  perform pg_temp.as_user(B); perform public.respond_dare(d7, true);
  path := pg_temp.fake_photo(B, d7, now() - interval '2 minutes');
  update public.dares set deadline = now() - interval '1 minute' where id = d7;
  perform public.dare_sweep();
  select * into d from public.dares where id = d7;
  insert into t_results(test, ok, detail) values ('unrecorded pre-deadline photo gets 10 min grace', d.status = 'accepted', d.status);
  update public.dares set deadline = now() - interval '11 minutes' where id = d7;
  update storage.objects set created_at = now() - interval '12 minutes' where name = path;
  perform public.dare_sweep();
  select * into d from public.dares where id = d7;
  insert into t_results(test, ok, detail) values ('after grace the photo is recorded -> review (not KIA)',
    d.status = 'review' and d.proof_path = path and d.ai_verdict = 'none', format('%s %s', d.status, d.ai_verdict));

  -- 8 proof stamped after deadline refused
  perform pg_temp.as_user(C);
  d := public.send_dare(B, 'Late proof', now() + interval '1 hour', 5, 5); d8 := d.id;
  perform pg_temp.as_user(B); perform public.respond_dare(d8, true);
  begin path := pg_temp.fake_photo(B, d8, now() + interval '2 hours'); perform public.submit_dare_proof_internal(B, d8, path); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm = 'Proof arrived after the deadline'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('proof stamped after deadline refused', ok, msg);

  -- 9 target over-balance at accept
  perform pg_temp.as_user(A);
  d := public.send_dare(C, 'All-in test', now() + interval '1 hour', 5, 50);
  update public.profiles set nerve = 40 where id = C;
  perform pg_temp.as_user(C);
  begin perform public.respond_dare(d.id, true); ok := false; msg := 'accepted';
  exception when others then ok := sqlerrm like 'Your stake (50) is more than your Nerve (40)%'; msg := sqlerrm; end;
  insert into t_results(test, ok, detail) values ('over-balance target stake blocked at accept', ok, msg);
  select nerve into v from public.profiles where id = C;
  insert into t_results(test, ok, detail) values ('blocked accept holds nothing', v = 40, v::text);
  perform public.respond_dare(d.id, false);

  -- 10 leaderboard + wall of KIA
  perform pg_temp.as_user(C);
  select count(*) into v from public.get_leaderboard() l where l.id in (A, B, C);
  insert into t_results(test, ok, detail) values ('leaderboard visible to signed-in third party, lists all 3', v = 3, v::text);
  select (array_agg(l.id order by l.rank, l.nerve desc))[1] = B into ok from public.get_leaderboard() l where l.id in (A, B, C);
  insert into t_results(test, ok, detail) values ('leaderboard ranks by dares survived (B first)', ok, '');
  j := public.get_public_profile(B);
  insert into t_results(test, ok, detail) values ('Wall of KIA: 2 entries, task + challenger name only',
    jsonb_array_length(j->'kia_wall') = 2 and (j->>'kia')::int = 2 and (j->>'dares_survived')::int = 2
    and (select bool_and((select array_agg(k order by k) from jsonb_object_keys(e) k) = array['at','challenger','task'])
           from jsonb_array_elements(j->'kia_wall') e)
    and (j->'kia_wall') @> '[{"task":"Eat a raw onion","challenger":"Tester a"}]'
    and (j->'kia_wall')::text not like '%dare-proofs%' and (j->'kia_wall')::text not like '%shallot%', (j->'kia_wall')::text);

  -- 11 RLS
  perform pg_temp.as_user(C);
  set local role authenticated;
  select count(*) into v from public.dares where id in (d1, d2, d3, d4, d5);
  msg := 'C sees A-B dares: ' || v;
  ok := v = 0;
  select count(*) into v from storage.objects where bucket_id = 'dare-proofs' and owner_id = B::text
     and (split_part(name, '/', 2) in (d3::text, d4::text, d5::text));
  msg := msg || ' | C sees B photos of A-B dares: ' || v; ok := ok and v = 0;
  select count(*) into v from storage.objects where bucket_id = 'dare-proofs' and split_part(name, '/', 2) = d7::text;
  msg := msg || ' | C (challenger) sees d7 proof: ' || v; ok := ok and v = 1;
  begin update public.dares set status = 'survived' where id = d6; select count(*) into v from public.dares where id = d6 and status = 'survived';
    ok := ok and false; msg := msg || ' | update allowed';
  exception when others then msg := msg || ' | ' || sqlerrm; end;
  begin insert into public.dares(challenger_id, target_id, task, deadline, challenger_stake, target_stake, code)
    values (C, A, 'x', now() + interval '1 hour', 5, 5, 'X-00'); ok := ok and false; msg := msg || ' | insert allowed';
  exception when others then msg := msg || ' | ' || sqlerrm; end;
  begin perform public._dare_survive(d6, 'approved', null); ok := ok and false; msg := msg || ' | _dare_survive allowed';
  exception when others then msg := msg || ' | ' || sqlerrm; end;
  begin perform public.dare_sweep(); ok := ok and false; msg := msg || ' | dare_sweep allowed';
  exception when others then msg := msg || ' | ' || sqlerrm; end;
  begin perform public.submit_dare_proof_internal(C, d8, 'x'); ok := ok and false; msg := msg || ' | submit allowed';
  exception when others then msg := msg || ' | ' || sqlerrm; end;
  begin perform public.set_dare_ai(d8, 'pass', 'x'); ok := ok and false; msg := msg || ' | set_dare_ai allowed';
  exception when others then msg := msg || ' | ' || sqlerrm; end;
  reset role;
  insert into t_results(test, ok, detail) values ('RLS: third party sees no dare rows/photos, cannot write or call internals', ok, msg);
  perform pg_temp.as_user(B);
  set local role authenticated;
  select count(*) into v from public.dares where id in (d1, d2, d3, d4, d5, d6, d7, d8);
  reset role;
  insert into t_results(test, ok, detail) values ('RLS: party (B) sees all 8 of their dares', v = 8, v::text);
end $$;

select n, test, ok, left(detail, 200) as detail from t_results order by n;
