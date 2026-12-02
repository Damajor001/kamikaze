-- KAMIKAZE Stage 2: Dare. One-attempt challenges between two players, judged by the challenger.
-- Re-runnable. Depends on 0001 (profiles, _fuse_code, pg_cron, storage).

-- ---------------------------------------------------------------- profile counters
alter table public.profiles add column if not exists dares_survived integer not null default 0;
alter table public.profiles add column if not exists kia integer not null default 0;
do $$ begin
  alter table public.profiles add constraint profiles_dares_survived_nonneg check (dares_survived >= 0);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.profiles add constraint profiles_kia_nonneg check (kia >= 0);
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------- dares
create table if not exists public.dares (
  id               uuid primary key default gen_random_uuid(),
  challenger_id    uuid not null references public.profiles(id) on delete cascade,
  target_id        uuid not null references public.profiles(id) on delete cascade,
  task             text not null check (char_length(task) between 1 and 120),
  deadline         timestamptz not null,
  challenger_stake integer not null check (challenger_stake >= 5),
  target_stake     integer not null check (target_stake >= 5),
  code             text not null,
  status           text not null default 'pending'
                   check (status in ('pending','accepted','review','survived','kia','declined','expired')),
  accepted_at      timestamptz,
  proof_path       text unique,                 -- dare-proofs/<target>/<dare>/<uuid>.jpg (one only)
  proof_taken_at   timestamptz,                 -- server time: storage object's created_at
  submitted_at     timestamptz,                 -- when the proof was recorded (starts the 24 h review clock)
  ai_verdict       text not null default 'none' check (ai_verdict in ('none','pending','pass','fail','unavailable')),
  ai_reason        text,                        -- advisory only, never decides the outcome
  review_note      text check (review_note is null or char_length(review_note) <= 200),
  reviewed_at      timestamptz,
  resolved_by      text check (resolved_by in ('approved','auto_approved','rejected','no_proof','declined','expired')),
  winner_id        uuid references public.profiles(id) on delete set null,
  payout           integer,                     -- Nerve paid to the winner (or refunded to the challenger)
  resolved_at      timestamptz,
  seen_challenger  boolean not null default true,
  seen_target      boolean not null default false,
  created_at       timestamptz not null default now(),
  check (challenger_id <> target_id)
);
create index if not exists dares_challenger_idx on public.dares(challenger_id, status);
create index if not exists dares_target_idx on public.dares(target_id, status);
create index if not exists dares_open_idx on public.dares(deadline) where status in ('pending','accepted');
create index if not exists dares_review_idx on public.dares(submitted_at) where status = 'review';
create index if not exists dares_kia_idx on public.dares(target_id, resolved_at desc) where status = 'kia';

alter table public.dares enable row level security;
revoke all on public.dares from anon, authenticated;
grant select on public.dares to authenticated;
drop policy if exists dares_parties_read on public.dares;
create policy dares_parties_read on public.dares for select to authenticated
  using (challenger_id = auth.uid() or target_id = auth.uid());
-- No write policies: every change goes through SECURITY DEFINER functions below.

-- ---------------------------------------------------------------- internal outcome helpers
create or replace function public._dare_survive(p_dare uuid, p_by text, p_note text default null)
returns public.dares language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.dares; v_pot int;
begin
  select * into d from public.dares where id = p_dare for update;
  if d.status <> 'review' then return d; end if;
  v_pot := d.target_stake + d.challenger_stake;
  update public.dares set status = 'survived', resolved_by = p_by, winner_id = d.target_id, payout = v_pot,
         review_note = nullif(left(btrim(coalesce(p_note, '')), 200), ''),
         reviewed_at = case when p_by = 'approved' then now() else reviewed_at end,
         resolved_at = now(), seen_target = false, seen_challenger = (p_by = 'approved')
   where id = p_dare returning * into d;
  update public.profiles set nerve = nerve + v_pot, streak = streak + 1,
         best_streak = greatest(best_streak, streak + 1), dares_survived = dares_survived + 1
   where id = d.target_id;
  return d;
end $$;

create or replace function public._dare_kia(p_dare uuid, p_by text, p_note text default null)
returns public.dares language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.dares; v_pot int;
begin
  select * into d from public.dares where id = p_dare for update;
  if d.status not in ('accepted','review') then return d; end if;
  v_pot := d.target_stake + d.challenger_stake;
  update public.dares set status = 'kia', resolved_by = p_by, winner_id = d.challenger_id, payout = v_pot,
         review_note = nullif(left(btrim(coalesce(p_note, '')), 200), ''),
         reviewed_at = case when p_by = 'rejected' then now() else reviewed_at end,
         resolved_at = now(), seen_target = false, seen_challenger = (p_by = 'rejected')
   where id = p_dare returning * into d;
  update public.profiles set nerve = nerve + v_pot where id = d.challenger_id;
  update public.profiles set kia = kia + 1 where id = d.target_id;
  return d;
end $$;

create or replace function public._dare_refund(p_dare uuid, p_by text)
returns public.dares language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.dares;
begin
  select * into d from public.dares where id = p_dare for update;
  if d.status <> 'pending' then return d; end if;
  update public.dares set status = p_by, resolved_by = p_by, winner_id = null, payout = d.challenger_stake,
         resolved_at = now(), seen_challenger = false, seen_target = true
   where id = p_dare returning * into d;
  update public.profiles set nerve = nerve + d.challenger_stake where id = d.challenger_id;
  return d;
end $$;

-- Record a proof photo that is already in storage (shared by the edge function and the sweep).
create or replace function public._dare_record_proof(p_dare uuid, p_path text, p_taken timestamptz, p_ai text)
returns public.dares language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.dares;
begin
  update public.dares set status = 'review', proof_path = p_path, proof_taken_at = p_taken,
         submitted_at = now(), ai_verdict = p_ai, seen_challenger = false
   where id = p_dare and status = 'accepted' and proof_path is null returning * into d;
  return d;
end $$;

-- Sweep (pg_cron every minute, and lazily from the client for the caller's own dares):
--  * pending past deadline -> expired, challenger refunded
--  * accepted past deadline with no proof -> KIA. If a photo was stamped by storage before the deadline but
--    never recorded (app closed mid-submit), wait up to 10 min for the edge function, then record it.
--  * review older than 24 h since submission -> auto-approved
create or replace function public.dare_sweep(p_user uuid default null)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare r record; o record; n int := 0;
begin
  for r in select id from public.dares
            where status = 'pending' and now() > deadline
              and (p_user is null or p_user in (challenger_id, target_id))
            for update skip locked
  loop perform public._dare_refund(r.id, 'expired'); n := n + 1; end loop;

  for r in select id, target_id, deadline from public.dares
            where status = 'accepted' and now() > deadline
              and (p_user is null or p_user in (challenger_id, target_id))
            for update skip locked
  loop
    select so.name, so.created_at into o from storage.objects so
     where so.bucket_id = 'dare-proofs' and so.owner_id = r.target_id::text
       and so.name like r.target_id::text || '/' || r.id::text || '/%'
     order by so.created_at asc limit 1;
    if not found then
      perform public._dare_kia(r.id, 'no_proof', null);
    elsif o.created_at > r.deadline then
      perform public._dare_kia(r.id, 'no_proof', null);
    else
      if now() <= r.deadline + interval '10 minutes' then continue; end if;
      perform public._dare_record_proof(r.id, o.name, o.created_at, 'none');
    end if;
    n := n + 1;
  end loop;

  for r in select id from public.dares
            where status = 'review' and now() > submitted_at + interval '24 hours'
              and (p_user is null or p_user in (challenger_id, target_id))
            for update skip locked
  loop perform public._dare_survive(r.id, 'auto_approved', null); n := n + 1; end loop;
  return n;
end $$;

-- ---------------------------------------------------------------- client RPCs
create or replace function public.sweep_my_dares()
returns integer language sql security definer set search_path = public, pg_temp as $$
  select public.dare_sweep(auth.uid());
$$;

-- Find a player to dare: exact email match, or display name contains the query. Never returns emails.
create or replace function public.find_players(p_query text)
returns table(id uuid, display_name text, nerve integer)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare q text := btrim(coalesce(p_query, ''));
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '28000'; end if;
  if char_length(q) < 2 then return; end if;
  if position('@' in q) > 0 then
    return query select p.id, p.display_name, p.nerve from public.profiles p join auth.users u on u.id = p.id
      where lower(u.email) = lower(q) and p.id <> auth.uid();
  else
    return query select p.id, p.display_name, p.nerve from public.profiles p
      where p.display_name ilike '%' || replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_') || '%'
        and p.id <> auth.uid()
      order by (lower(p.display_name) = lower(q)) desc, p.display_name limit 10;
  end if;
end $$;

create or replace function public.send_dare(p_target uuid, p_task text, p_deadline timestamptz,
                                            p_stake integer, p_target_stake integer)
returns public.dares language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid(); v_nerve int; v_tnerve int; d public.dares;
begin
  if v_uid is null then raise exception 'Not signed in' using errcode = '28000'; end if;
  if p_target is null then raise exception 'Pick a player to dare' using errcode = '22023'; end if;
  if p_target = v_uid then raise exception 'You cannot dare yourself' using errcode = '22023'; end if;
  select nerve into v_tnerve from public.profiles where id = p_target;
  if not found then raise exception 'No KAMIKAZE player found' using errcode = '22023'; end if;
  p_task := btrim(coalesce(p_task, ''));
  if char_length(p_task) < 1 or char_length(p_task) > 120 then
    raise exception 'Dare task must be 1-120 characters' using errcode = '22023'; end if;
  if p_deadline is null or p_deadline < now() + interval '14 minutes' then
    raise exception 'Deadline must be at least 15 minutes away' using errcode = '22023'; end if;
  if p_deadline > now() + interval '7 days 2 minutes' then
    raise exception 'Deadline can be at most 7 days away' using errcode = '22023'; end if;
  if p_stake is null or p_stake < 5 or p_target_stake is null or p_target_stake < 5 then
    raise exception 'Minimum stake is 5 Nerve on each side' using errcode = '22023'; end if;
  select nerve into v_nerve from public.profiles where id = v_uid for update;
  if not found then raise exception 'Profile missing' using errcode = 'P0002'; end if;
  if p_stake > v_nerve then
    raise exception 'Stake (%) is more than your Nerve (%)', p_stake, v_nerve using errcode = '22023'; end if;
  if p_target_stake > v_tnerve then
    raise exception 'Their stake (%) is more than their Nerve (%)', p_target_stake, v_tnerve using errcode = '22023'; end if;
  if (select count(*) from public.dares where challenger_id = v_uid and target_id = p_target and status = 'pending') >= 5 then
    raise exception 'You already have 5 unanswered dares waiting on this player' using errcode = '22023'; end if;

  update public.profiles set nerve = nerve - p_stake where id = v_uid;
  insert into public.dares(challenger_id, target_id, task, deadline, challenger_stake, target_stake, code)
  values (v_uid, p_target, p_task, p_deadline, p_stake, p_target_stake, public._fuse_code())
  returning * into d;
  return d;
end $$;

create or replace function public.respond_dare(p_dare uuid, p_accept boolean)
returns public.dares language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.dares; v_nerve int;
begin
  select * into d from public.dares where id = p_dare for update;
  if not found or d.target_id is distinct from auth.uid() then
    raise exception 'Dare not found' using errcode = '42501'; end if;
  if d.status <> 'pending' then raise exception 'This dare is no longer open (%)', d.status using errcode = '22023'; end if;
  if now() > d.deadline then raise exception 'This dare has expired' using errcode = '22023'; end if;
  if p_accept is not true then return public._dare_refund(p_dare, 'declined'); end if;
  select nerve into v_nerve from public.profiles where id = d.target_id for update;
  if d.target_stake > v_nerve then
    raise exception 'Your stake (%) is more than your Nerve (%)', d.target_stake, v_nerve using errcode = '22023'; end if;
  update public.profiles set nerve = nerve - d.target_stake where id = d.target_id;
  update public.dares set status = 'accepted', accepted_at = now(), seen_challenger = false, seen_target = true
   where id = p_dare returning * into d;
  return d;
end $$;

create or replace function public.review_dare(p_dare uuid, p_approve boolean, p_reason text default null)
returns public.dares language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.dares; v_reason text := btrim(coalesce(p_reason, ''));
begin
  select * into d from public.dares where id = p_dare for update;
  if not found or (d.challenger_id is distinct from auth.uid() and d.target_id is distinct from auth.uid()) then
    raise exception 'Dare not found' using errcode = '42501'; end if;
  if d.challenger_id is distinct from auth.uid() then
    raise exception 'Only the challenger can judge this proof' using errcode = '42501'; end if;
  if d.status <> 'review' then raise exception 'Nothing to review here (%)', d.status using errcode = '22023'; end if;
  if char_length(v_reason) > 200 then raise exception 'Reason is limited to 200 characters' using errcode = '22023'; end if;
  if p_approve is true then return public._dare_survive(p_dare, 'approved', v_reason); end if;
  if char_length(v_reason) < 3 then raise exception 'A rejection needs a reason' using errcode = '22023'; end if;
  return public._dare_kia(p_dare, 'rejected', v_reason);
end $$;

create or replace function public.mark_dare_seen(p_dare uuid)
returns void language sql security definer set search_path = public, pg_temp as $$
  update public.dares set
    seen_challenger = case when challenger_id = auth.uid() then true else seen_challenger end,
    seen_target     = case when target_id = auth.uid() then true else seen_target end
  where id = p_dare and ((challenger_id = auth.uid() and not seen_challenger)
                      or (target_id = auth.uid() and not seen_target));
$$;

-- Inbox counts. Badge = incoming (answer it) + to_review (judge it) + unseen updates on any other dare.
create or replace function public.dare_inbox()
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  with mine as (
    select d.*,
      (d.target_id = auth.uid() and d.status = 'pending') as is_incoming,
      (d.challenger_id = auth.uid() and d.status = 'review') as is_review,
      (d.target_id = auth.uid() and d.status = 'accepted') as is_my_shot,
      case when d.challenger_id = auth.uid() then not d.seen_challenger else not d.seen_target end as unseen
    from public.dares d where auth.uid() in (d.challenger_id, d.target_id))
  select jsonb_build_object(
    'incoming',  count(*) filter (where is_incoming),
    'to_review', count(*) filter (where is_review),
    'my_shot',   count(*) filter (where is_my_shot),
    'unseen',    count(*) filter (where unseen and not is_incoming and not is_review),
    'badge',     count(*) filter (where is_incoming or is_review or unseen))
  from mine;
$$;

create or replace function public.get_leaderboard(p_limit integer default 100)
returns table(rank bigint, id uuid, display_name text, dares_survived integer, kia integer, nerve integer, streak integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select rank() over (order by p.dares_survived desc, p.kia asc), p.id, p.display_name,
         p.dares_survived, p.kia, p.nerve, p.streak
    from public.profiles p
   where auth.uid() is not null
   order by p.dares_survived desc, p.kia asc, p.nerve desc, p.display_name
   limit least(greatest(coalesce(p_limit, 100), 1), 200);
$$;

-- Public profile now also carries dare counts and the Wall of KIA (task + challenger name only, never photos).
create or replace function public.get_public_profile(p_user uuid)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'id', pr.id, 'display_name', pr.display_name, 'nerve', pr.nerve, 'streak', pr.streak,
    'best_streak', pr.best_streak, 'dares_survived', pr.dares_survived, 'kia', pr.kia,
    'survived', (select count(*) from public.fuses where user_id = pr.id and status in ('survived','unchecked')),
    'burned',   (select count(*) from public.fuses where user_id = pr.id and status = 'burned'),
    'forfeits', coalesce((select jsonb_agg(jsonb_build_object('title', title, 'forfeit_note', forfeit_note,
                                   'stake', stake, 'burned_at', resolved_at) order by resolved_at desc)
                           from public.fuses where user_id = pr.id and status = 'burned'
                             and forfeit_note is not null), '[]'::jsonb),
    'kia_wall', coalesce((select jsonb_agg(x.w order by x.at desc) from (
                   select jsonb_build_object('task', d.task, 'challenger', c.display_name, 'at', d.resolved_at) as w,
                          d.resolved_at as at
                     from public.dares d join public.profiles c on c.id = d.challenger_id
                    where d.target_id = pr.id and d.status = 'kia'
                    order by d.resolved_at desc limit 50) x(w, at)), '[]'::jsonb))
  from public.profiles pr where pr.id = p_user and auth.uid() is not null;
$$;

-- ---------------------------------------------------------------- service-role only (edge function)
create or replace function public.submit_dare_proof_internal(p_user uuid, p_dare uuid, p_path text)
returns public.dares language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.dares; o record;
begin
  select * into d from public.dares where id = p_dare for update;
  if not found or d.target_id <> p_user then raise exception 'Dare not found' using errcode = '42501'; end if;
  if d.proof_path is not null then raise exception 'Proof already submitted. One shot only' using errcode = '22023'; end if;
  if d.status <> 'accepted' then raise exception 'Dare is not waiting for proof (%)', d.status using errcode = '22023'; end if;
  if p_path is null or p_path not like p_user::text || '/' || p_dare::text || '/%' then
    raise exception 'Bad proof path' using errcode = '22023'; end if;
  select so.name, so.created_at into o from storage.objects so
   where so.bucket_id = 'dare-proofs' and so.owner_id = p_user::text
     and so.name like p_user::text || '/' || p_dare::text || '/%'
   order by so.created_at asc limit 1;
  if not found then raise exception 'Proof photo not found' using errcode = '22023'; end if;
  if o.name <> p_path then raise exception 'Only your first photo counts. One shot only' using errcode = '22023'; end if;
  if o.created_at > d.deadline then raise exception 'Proof arrived after the deadline' using errcode = '22023'; end if;
  return public._dare_record_proof(p_dare, p_path, o.created_at, 'pending');
end $$;

create or replace function public.set_dare_ai(p_dare uuid, p_verdict text, p_reason text)
returns public.dares language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.dares;
begin
  if p_verdict not in ('pass','fail','unavailable') then raise exception 'bad verdict'; end if;
  update public.dares set ai_verdict = p_verdict, ai_reason = left(p_reason, 500)
   where id = p_dare and ai_verdict = 'pending' returning * into d;
  return d;
end $$;

-- Used by the storage insert policy: one photo per accepted dare, by the target, before the deadline.
create or replace function public.dare_upload_ok(p_name text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select auth.uid() is not null
     and split_part(p_name, '/', 1) = auth.uid()::text
     and exists (select 1 from public.dares d
                  where d.id::text = split_part(p_name, '/', 2) and d.target_id = auth.uid()
                    and d.status = 'accepted' and d.proof_path is null and now() <= d.deadline)
     and not exists (select 1 from storage.objects so
                      where so.bucket_id = 'dare-proofs'
                        and so.name like split_part(p_name, '/', 1) || '/' || split_part(p_name, '/', 2) || '/%');
$$;

create or replace function public.dare_photo_readable(p_name text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select auth.uid() is not null and (
    split_part(p_name, '/', 1) = auth.uid()::text
    or exists (select 1 from public.dares d where d.proof_path = p_name and d.challenger_id = auth.uid()));
$$;

-- ---------------------------------------------------------------- grants
revoke execute on function public._dare_survive(uuid,text,text), public._dare_kia(uuid,text,text),
  public._dare_refund(uuid,text), public._dare_record_proof(uuid,text,timestamptz,text),
  public.dare_sweep(uuid), public.submit_dare_proof_internal(uuid,uuid,text), public.set_dare_ai(uuid,text,text),
  public.sweep_my_dares(), public.find_players(text), public.send_dare(uuid,text,timestamptz,integer,integer),
  public.respond_dare(uuid,boolean), public.review_dare(uuid,boolean,text), public.mark_dare_seen(uuid),
  public.dare_inbox(), public.get_leaderboard(integer), public.dare_upload_ok(text), public.dare_photo_readable(text)
  from public, anon, authenticated;
grant execute on function public.sweep_my_dares(), public.find_players(text),
  public.send_dare(uuid,text,timestamptz,integer,integer), public.respond_dare(uuid,boolean),
  public.review_dare(uuid,boolean,text), public.mark_dare_seen(uuid), public.dare_inbox(),
  public.get_leaderboard(integer), public.get_public_profile(uuid),
  public.dare_upload_ok(text), public.dare_photo_readable(text) to authenticated;
grant execute on function public.submit_dare_proof_internal(uuid,uuid,text), public.set_dare_ai(uuid,text,text),
  public.dare_sweep(uuid) to service_role;

-- ---------------------------------------------------------------- storage: private bucket for dare proofs
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('dare-proofs', 'dare-proofs', false, 6291456, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists dare_proofs_upload on storage.objects;
create policy dare_proofs_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'dare-proofs' and public.dare_upload_ok(name));

drop policy if exists dare_proofs_read on storage.objects;
create policy dare_proofs_read on storage.objects for select to authenticated
  using (bucket_id = 'dare-proofs' and public.dare_photo_readable(name));

-- ---------------------------------------------------------------- realtime (RLS-filtered change feed)
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                      and schemaname = 'public' and tablename = 'dares') then
    alter publication supabase_realtime add table public.dares;
  end if;
end $$;

-- ---------------------------------------------------------------- cron
do $$ begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'kamikaze-dare-sweep';
  perform cron.schedule('kamikaze-dare-sweep', '* * * * *', 'select public.dare_sweep()');
end $$;
