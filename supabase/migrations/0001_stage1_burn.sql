-- KAMIKAZE Stage 1: profiles, Burn fuses, proofs, outcomes, storage, cron.
-- Idempotent-ish: safe to re-run on an empty project.

create extension if not exists pgcrypto;
create extension if not exists pg_cron;

-- ---------------------------------------------------------------- tables
create table if not exists public.profiles (
  id           uuid primary key references auth.users(id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 40),
  nerve        integer not null default 100 check (nerve >= 0),
  streak       integer not null default 0 check (streak >= 0),
  best_streak  integer not null default 0 check (best_streak >= 0),
  created_at   timestamptz not null default now()
);

create table if not exists public.fuses (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles(id) on delete cascade,
  title         text not null check (char_length(title) between 1 and 120),
  deadline      timestamptz not null,
  stake         integer not null check (stake >= 5),
  forfeit_note  text check (forfeit_note is null or char_length(forfeit_note) <= 200),
  code          text not null,
  witness_id    uuid references public.profiles(id) on delete set null,
  status        text not null default 'active'
                check (status in ('active','review','survived','unchecked','burned')),
  attempts      integer not null default 0 check (attempts between 0 and 5),
  reward        integer,            -- nerve returned on resolve (stake+bonus, stake, or 0)
  resolved_by   text check (resolved_by in ('ai','witness','unchecked','burn')),
  created_at    timestamptz not null default now(),
  resolved_at   timestamptz
);
create index if not exists fuses_user_idx on public.fuses(user_id, status);
create index if not exists fuses_witness_idx on public.fuses(witness_id) where witness_id is not null;
create index if not exists fuses_expiry_idx on public.fuses(deadline) where status in ('active','review');

create table if not exists public.proofs (
  id             uuid primary key default gen_random_uuid(),
  fuse_id        uuid not null references public.fuses(id) on delete cascade,
  user_id        uuid not null references public.profiles(id) on delete cascade,
  storage_path   text not null unique,
  submitted_at   timestamptz not null,     -- server time: storage object's created_at
  ai_verdict     text not null default 'pending'
                 check (ai_verdict in ('pending','pass','fail','unavailable')),
  ai_reason      text,
  witness_status text not null default 'none'
                 check (witness_status in ('none','pending','approved','rejected')),
  witness_note   text check (witness_note is null or char_length(witness_note) <= 200),
  reviewed_at    timestamptz,
  created_at     timestamptz not null default clock_timestamp()
);
create index if not exists proofs_fuse_idx on public.proofs(fuse_id, created_at desc);

alter table public.proofs alter column created_at set default clock_timestamp();

-- ---------------------------------------------------------------- RLS
alter table public.profiles enable row level security;
alter table public.fuses    enable row level security;
alter table public.proofs   enable row level security;

revoke all on public.profiles, public.fuses, public.proofs from anon, authenticated;
grant select on public.profiles, public.fuses, public.proofs to authenticated;

drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated using (true);

drop policy if exists fuses_read on public.fuses;
create policy fuses_read on public.fuses for select to authenticated
  using (user_id = auth.uid() or witness_id = auth.uid());

drop policy if exists proofs_read on public.proofs;
create policy proofs_read on public.proofs for select to authenticated
  using (
    user_id = auth.uid()
    or (witness_status <> 'none' and exists (
          select 1 from public.fuses f where f.id = proofs.fuse_id and f.witness_id = auth.uid()))
  );
-- No insert/update/delete policies: all writes go through SECURITY DEFINER functions.

-- ---------------------------------------------------------------- sign-up trigger
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare v_name text;
begin
  v_name := nullif(btrim(coalesce(new.raw_user_meta_data->>'display_name', '')), '');
  if v_name is null then v_name := split_part(coalesce(new.email, 'player'), '@', 1); end if;
  insert into public.profiles(id, display_name) values (new.id, left(v_name, 40))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------- internal helpers
create or replace function public._fuse_code()
returns text language sql volatile as $$
  select (array['EMBER','BLAZE','FLARE','SPARK','CINDER','TORCH','NOVA','HAVOC','RAZOR','VIPER',
                'ONYX','TITAN','COMET','STORM','RAVEN','GHOST','SABRE','INFERNO','RAGE','DRAGON'])
         [1 + floor(random()*20)::int] || '-' || lpad(floor(random()*100)::int::text, 2, '0');
$$;

create or replace function public._survive(p_fuse uuid, p_by text, p_bonus boolean)
returns public.fuses language plpgsql security definer set search_path = public, pg_temp as $$
declare f public.fuses; v_reward int;
begin
  select * into f from public.fuses where id = p_fuse for update;
  if f.status not in ('active','review') then return f; end if;
  v_reward := f.stake + case when p_bonus then greatest(2, round(f.stake * 0.2)::int) else 0 end;
  update public.fuses set status = case when p_bonus then 'survived' else 'unchecked' end,
         reward = v_reward, resolved_by = p_by, resolved_at = now()
   where id = p_fuse returning * into f;
  update public.profiles set nerve = nerve + v_reward,
         streak = case when p_bonus then streak + 1 else streak end,
         best_streak = greatest(best_streak, case when p_bonus then streak + 1 else streak end)
   where id = f.user_id;
  return f;
end $$;

create or replace function public._burn(p_fuse uuid)
returns public.fuses language plpgsql security definer set search_path = public, pg_temp as $$
declare f public.fuses;
begin
  select * into f from public.fuses where id = p_fuse for update;
  if f.status not in ('active','review') then return f; end if;
  update public.fuses set status = 'burned', reward = 0, resolved_by = 'burn', resolved_at = now()
   where id = p_fuse returning * into f;
  update public.proofs set witness_status = 'rejected', reviewed_at = now(),
         witness_note = coalesce(witness_note, 'Fuse burned before review')
   where fuse_id = p_fuse and witness_status = 'pending';
  update public.profiles set streak = 0 where id = f.user_id;
  return f;
end $$;

-- Burn rule:
--  * active fuse: burns once now() > deadline, except a 10 minute grace when a proof
--    was submitted (server time) in the last 10 minutes before the deadline, so the
--    AI result / witness hand-off can land. Hard stop at deadline + 10 min.
--  * review fuse (proof with witness): witness has until deadline + 24h.
create or replace function public.burn_expired(p_user uuid default null)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare r record; n int := 0;
begin
  for r in
    select f.id from public.fuses f
     where (p_user is null or f.user_id = p_user)
       and ((f.status = 'active' and now() > f.deadline and (
               now() > f.deadline + interval '10 minutes'
               or not exists (select 1 from public.proofs p where p.fuse_id = f.id
                               and p.submitted_at between f.deadline - interval '10 minutes' and f.deadline)))
         or (f.status = 'review' and now() > f.deadline + interval '24 hours'))
     for update skip locked
  loop
    perform public._burn(r.id); n := n + 1;
  end loop;
  return n;
end $$;

-- ---------------------------------------------------------------- client RPCs
create or replace function public.sweep_my_fuses()
returns integer language sql security definer set search_path = public, pg_temp as $$
  select public.burn_expired(auth.uid());
$$;

create or replace function public.light_fuse(p_title text, p_deadline timestamptz, p_stake integer,
                                             p_forfeit text default null, p_witness_email text default null)
returns public.fuses language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid(); v_nerve int; v_witness uuid; v_code text; f public.fuses; i int := 0;
begin
  if v_uid is null then raise exception 'Not signed in' using errcode = '28000'; end if;
  p_title := btrim(coalesce(p_title, ''));
  if char_length(p_title) < 1 or char_length(p_title) > 120 then
    raise exception 'Task title must be 1-120 characters' using errcode = '22023'; end if;
  if p_deadline is null or p_deadline < now() + interval '14 minutes' then
    raise exception 'Deadline must be at least 15 minutes away' using errcode = '22023'; end if;
  if p_deadline > now() + interval '7 days 2 minutes' then
    raise exception 'Deadline can be at most 7 days away' using errcode = '22023'; end if;
  p_forfeit := nullif(btrim(coalesce(p_forfeit, '')), '');
  if p_forfeit is not null and char_length(p_forfeit) > 200 then
    raise exception 'Forfeit note is limited to 200 characters' using errcode = '22023'; end if;

  select nerve into v_nerve from public.profiles where id = v_uid for update;
  if not found then raise exception 'Profile missing' using errcode = 'P0002'; end if;
  if p_stake is null or p_stake < 5 then
    raise exception 'Minimum stake is 5 Nerve' using errcode = '22023'; end if;
  if p_stake > v_nerve then
    raise exception 'Stake (%) is more than your Nerve (%)', p_stake, v_nerve using errcode = '22023'; end if;

  p_witness_email := nullif(lower(btrim(coalesce(p_witness_email, ''))), '');
  if p_witness_email is not null then
    select u.id into v_witness from auth.users u where lower(u.email) = p_witness_email;
    if v_witness is null then raise exception 'No KAMIKAZE player with that witness email' using errcode = '22023'; end if;
    if v_witness = v_uid then raise exception 'You cannot witness your own fuse' using errcode = '22023'; end if;
  end if;

  loop
    v_code := public._fuse_code(); i := i + 1;
    exit when i > 20 or not exists (select 1 from public.fuses where user_id = v_uid
                                     and status in ('active','review') and code = v_code);
  end loop;

  update public.profiles set nerve = nerve - p_stake where id = v_uid;
  insert into public.fuses(user_id, title, deadline, stake, forfeit_note, code, witness_id)
  values (v_uid, p_title, p_deadline, p_stake, p_forfeit, v_code, v_witness) returning * into f;
  return f;
end $$;

-- Called only by the check-proof edge function (service_role).
create or replace function public.submit_proof_internal(p_user uuid, p_fuse uuid, p_path text)
returns public.proofs language plpgsql security definer set search_path = public, pg_temp as $$
declare f public.fuses; v_created timestamptz; p public.proofs;
begin
  select * into f from public.fuses where id = p_fuse for update;
  if not found or f.user_id <> p_user then raise exception 'Fuse not found' using errcode = '42501'; end if;
  if f.status <> 'active' then raise exception 'Fuse is not active (%)', f.status using errcode = '22023'; end if;
  if f.attempts >= 5 then raise exception 'No proof attempts left' using errcode = '22023'; end if;
  if p_path is null or p_path not like p_user::text || '/' || p_fuse::text || '/%' then
    raise exception 'Bad proof path' using errcode = '22023'; end if;
  select o.created_at into v_created from storage.objects o
   where o.bucket_id = 'proofs' and o.name = p_path and o.owner_id = p_user::text;
  if v_created is null then raise exception 'Proof photo not found' using errcode = '22023'; end if;
  if v_created > f.deadline then raise exception 'Proof arrived after the deadline' using errcode = '22023'; end if;
  if exists (select 1 from public.proofs where fuse_id = p_fuse and ai_verdict = 'pending'
              and created_at > now() - interval '2 minutes') then
    raise exception 'A check is already running for this fuse' using errcode = '22023'; end if;

  update public.fuses set attempts = attempts + 1 where id = p_fuse;
  insert into public.proofs(fuse_id, user_id, storage_path, submitted_at)
  values (p_fuse, p_user, p_path, v_created) returning * into p;
  return p;
end $$;

-- Called only by the check-proof edge function (service_role).
create or replace function public.apply_ai_verdict(p_proof uuid, p_verdict text, p_reason text)
returns public.fuses language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.proofs; f public.fuses;
begin
  if p_verdict not in ('pass','fail','unavailable') then raise exception 'bad verdict'; end if;
  update public.proofs set ai_verdict = p_verdict, ai_reason = left(p_reason, 500)
   where id = p_proof and ai_verdict = 'pending' returning * into p;
  if not found then raise exception 'Proof not pending' using errcode = '22023'; end if;
  if p_verdict = 'pass' then
    select * into f from public._survive(p.fuse_id, 'ai', true);
  else
    select * into f from public.fuses where id = p.fuse_id;
  end if;
  return f;
end $$;

create or replace function public.send_to_witness(p_proof uuid)
returns public.fuses language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.proofs; f public.fuses;
begin
  select * into p from public.proofs where id = p_proof and user_id = auth.uid();
  if not found then raise exception 'Proof not found' using errcode = '42501'; end if;
  select * into f from public.fuses where id = p.fuse_id for update;
  if f.witness_id is null then raise exception 'This fuse has no witness' using errcode = '22023'; end if;
  if f.status <> 'active' then raise exception 'Fuse is not active (%)', f.status using errcode = '22023'; end if;
  if p.ai_verdict not in ('fail','unavailable') then
    raise exception 'Only a failed or unchecked proof can go to the witness' using errcode = '22023'; end if;
  if p.submitted_at > f.deadline then raise exception 'Proof arrived after the deadline' using errcode = '22023'; end if;
  update public.proofs set witness_status = 'pending' where id = p_proof;
  update public.fuses set status = 'review' where id = f.id returning * into f;
  return f;
end $$;

create or replace function public.witness_review(p_proof uuid, p_approve boolean, p_note text default null)
returns public.fuses language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.proofs; f public.fuses;
begin
  select * into p from public.proofs where id = p_proof for update;
  if not found then raise exception 'Proof not found' using errcode = '42501'; end if;
  select * into f from public.fuses where id = p.fuse_id for update;
  if f.witness_id is distinct from auth.uid() then raise exception 'You are not the witness' using errcode = '42501'; end if;
  if p.witness_status <> 'pending' or f.status <> 'review' then
    raise exception 'Nothing to review here' using errcode = '22023'; end if;
  update public.proofs set witness_status = case when p_approve then 'approved' else 'rejected' end,
         witness_note = nullif(left(btrim(coalesce(p_note, '')), 200), ''), reviewed_at = now()
   where id = p_proof;
  if p_approve then
    select * into f from public._survive(f.id, 'witness', true);
  elsif now() > f.deadline then
    select * into f from public._burn(f.id);
  else
    update public.fuses set status = 'active' where id = f.id returning * into f;
  end if;
  return f;
end $$;

-- No witness + AI unavailable: get the stake back, no bonus, streak unchanged.
create or replace function public.finish_unchecked(p_fuse uuid)
returns public.fuses language plpgsql security definer set search_path = public, pg_temp as $$
declare f public.fuses; p public.proofs;
begin
  select * into f from public.fuses where id = p_fuse and user_id = auth.uid() for update;
  if not found then raise exception 'Fuse not found' using errcode = '42501'; end if;
  if f.status <> 'active' then raise exception 'Fuse is not active (%)', f.status using errcode = '22023'; end if;
  if f.witness_id is not null then raise exception 'This fuse has a witness: send the proof to them' using errcode = '22023'; end if;
  select * into p from public.proofs where fuse_id = f.id order by created_at desc, submitted_at desc limit 1;
  if not found or p.ai_verdict <> 'unavailable' or p.submitted_at > f.deadline then
    raise exception 'Finish unchecked needs a proof taken before the deadline while the AI check was unavailable'
      using errcode = '22023'; end if;
  return public._survive(f.id, 'unchecked', false);
end $$;

create or replace function public.update_display_name(p_name text)
returns public.profiles language plpgsql security definer set search_path = public, pg_temp as $$
declare r public.profiles;
begin
  p_name := btrim(coalesce(p_name, ''));
  if char_length(p_name) < 1 or char_length(p_name) > 40 then raise exception 'Name must be 1-40 characters'; end if;
  update public.profiles set display_name = p_name where id = auth.uid() returning * into r;
  return r;
end $$;

create or replace function public.get_public_profile(p_user uuid)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'id', pr.id, 'display_name', pr.display_name, 'nerve', pr.nerve, 'streak', pr.streak,
    'best_streak', pr.best_streak,
    'survived', (select count(*) from public.fuses where user_id = pr.id and status in ('survived','unchecked')),
    'burned',   (select count(*) from public.fuses where user_id = pr.id and status = 'burned'),
    'forfeits', coalesce((select jsonb_agg(jsonb_build_object('title', title, 'forfeit_note', forfeit_note,
                                   'stake', stake, 'burned_at', resolved_at) order by resolved_at desc)
                           from public.fuses where user_id = pr.id and status = 'burned'
                             and forfeit_note is not null), '[]'::jsonb))
  from public.profiles pr where pr.id = p_user and auth.uid() is not null;
$$;

-- ---------------------------------------------------------------- function grants
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.sweep_my_fuses(), public.light_fuse(text,timestamptz,integer,text,text),
  public.send_to_witness(uuid), public.witness_review(uuid,boolean,text), public.finish_unchecked(uuid),
  public.update_display_name(text), public.get_public_profile(uuid) to authenticated;
grant execute on function public.submit_proof_internal(uuid,uuid,text), public.apply_ai_verdict(uuid,text,text),
  public.burn_expired(uuid) to service_role;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

-- ---------------------------------------------------------------- storage
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('proofs', 'proofs', false, 6291456, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists proofs_owner_upload on storage.objects;
create policy proofs_owner_upload on storage.objects for insert to authenticated
  with check (
    bucket_id = 'proofs'
    and (storage.foldername(name))[1] = auth.uid()::text
    and exists (select 1 from public.fuses f
                 where f.id::text = (storage.foldername(name))[2]
                   and f.user_id = auth.uid() and f.status = 'active' and now() <= f.deadline
                   and f.attempts < 5)
  );

drop policy if exists proofs_owner_witness_read on storage.objects;
create policy proofs_owner_witness_read on storage.objects for select to authenticated
  using (
    bucket_id = 'proofs' and (
      (storage.foldername(name))[1] = auth.uid()::text
      or exists (select 1 from public.proofs p join public.fuses f on f.id = p.fuse_id
                  where p.storage_path = storage.objects.name and p.witness_status <> 'none'
                    and f.witness_id = auth.uid()))
  );

-- ---------------------------------------------------------------- cron
do $$ begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'kamikaze-burn-expired';
  perform cron.schedule('kamikaze-burn-expired', '* * * * *', 'select public.burn_expired()');
end $$;
