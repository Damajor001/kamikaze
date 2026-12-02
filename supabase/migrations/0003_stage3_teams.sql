-- KAMIKAZE Stage 3: Team Tasks. Teams with invite codes, roles (admin / manager / member), staked tasks,
-- live-photo proof, reviewer approval. Re-runnable. Depends on 0001 (profiles, _fuse_code) and 0002.
--
-- Assignment lifecycle (task_assignments.status):
--   offered  (stake > 0: waiting for the member to accept; nothing held yet)
--   active   (stake held; member may submit proof)          -> review (a proof is waiting for a reviewer)
--   review   -> approved (stake + bonus back, team score +1) | active (rejected, resubmit allowed) | failed (final reject)
--   active past deadline -> failed (missed, stake lost)     offered past deadline -> failed (not_accepted, nothing held)
--   declined (member said no to a staked task)              cancelled (task cancelled / member removed: stake refunded)
-- A proof waiting in review is NEVER auto-approved; it stays in the reviewer queue (with its age) until judged.

-- ---------------------------------------------------------------- tables
create table if not exists public.teams (
  id            uuid primary key default gen_random_uuid(),
  name          text not null check (char_length(name) between 2 and 60),
  owner_id      uuid not null references public.profiles(id) on delete cascade,
  invite_code   text not null unique,
  invites_open  boolean not null default true,
  bonus_pct     integer not null default 20 check (bonus_pct between 0 and 100),
  created_at    timestamptz not null default now()
);

create table if not exists public.team_members (
  team_id    uuid not null references public.teams(id) on delete cascade,
  user_id    uuid not null references public.profiles(id) on delete cascade,
  role       text not null default 'member' check (role in ('admin','manager','member')),
  score      integer not null default 0 check (score >= 0),
  joined_at  timestamptz not null default now(),
  primary key (team_id, user_id)
);
create unique index if not exists team_members_one_admin on public.team_members(team_id) where role = 'admin';
create index if not exists team_members_user_idx on public.team_members(user_id);

create table if not exists public.team_tasks (
  id              uuid primary key default gen_random_uuid(),
  team_id         uuid not null references public.teams(id) on delete cascade,
  created_by      uuid references public.profiles(id) on delete set null,
  title           text not null check (char_length(title) between 1 and 120),
  details         text check (details is null or char_length(details) <= 1000),
  deadline        timestamptz not null,
  stake           integer not null default 0 check (stake between 0 and 1000),
  bonus_pct       integer not null check (bonus_pct between 0 and 100),   -- snapshot of the team bonus at creation
  allow_resubmit  boolean not null default false,
  max_attempts    integer not null default 1 check (max_attempts between 1 and 10),
  cancelled_at    timestamptz,
  created_at      timestamptz not null default now(),
  check (allow_resubmit or max_attempts = 1)
);
create index if not exists team_tasks_team_idx on public.team_tasks(team_id, deadline);

create table if not exists public.task_assignments (
  id           uuid primary key default gen_random_uuid(),
  task_id      uuid not null references public.team_tasks(id) on delete cascade,
  team_id      uuid not null references public.teams(id) on delete cascade,
  user_id      uuid not null references public.profiles(id) on delete cascade,
  code         text not null,                                   -- per member, must be visible in the photo
  status       text not null check (status in ('offered','active','review','approved','failed','declined','cancelled')),
  stake_held   integer not null default 0 check (stake_held >= 0),
  attempts     integer not null default 0 check (attempts between 0 and 10),
  accepted_at  timestamptz,
  payout       integer,                                         -- Nerve returned on resolve
  resolved_by  text check (resolved_by in ('approved','rejected','missed','not_accepted','declined','cancelled','removed','left')),
  resolved_at  timestamptz,
  seen_member  boolean not null default false,
  created_at   timestamptz not null default now(),
  unique (task_id, user_id)
);
create index if not exists task_assignments_user_idx on public.task_assignments(user_id, status);
create index if not exists task_assignments_team_idx on public.task_assignments(team_id, status);
create index if not exists task_assignments_open_idx on public.task_assignments(task_id) where status in ('offered','active');

create table if not exists public.task_proofs (
  id             uuid primary key default gen_random_uuid(),
  assignment_id  uuid not null references public.task_assignments(id) on delete cascade,
  task_id        uuid not null references public.team_tasks(id) on delete cascade,
  team_id        uuid not null references public.teams(id) on delete cascade,
  user_id        uuid not null references public.profiles(id) on delete cascade,
  attempt_no     integer not null,
  storage_path   text not null unique,                          -- team-proofs/<uid>/<assignment>/<uuid>.jpg
  note           text check (note is null or char_length(note) <= 300),
  taken_at       timestamptz not null,                          -- server time: storage object's created_at
  submitted_at   timestamptz not null default now(),            -- recorded time: starts the queue age
  ai_verdict     text not null default 'pending' check (ai_verdict in ('none','pending','pass','fail','unavailable')),
  ai_reason      text,                                          -- advisory for the reviewer only
  review_status  text not null default 'pending' check (review_status in ('pending','approved','rejected','void')),
  review_reason  text check (review_reason is null or char_length(review_reason) <= 200),
  reviewed_by    uuid references public.profiles(id) on delete set null,
  reviewed_at    timestamptz
);
create index if not exists task_proofs_queue_idx on public.task_proofs(team_id, submitted_at) where review_status = 'pending';
create index if not exists task_proofs_assignment_idx on public.task_proofs(assignment_id, attempt_no);

-- ---------------------------------------------------------------- membership helpers (used by RLS)
create or replace function public.team_role(p_team uuid)
returns text language sql stable security definer set search_path = public, pg_temp as $$
  select role from public.team_members where team_id = p_team and user_id = auth.uid();
$$;
create or replace function public.is_team_member(p_team uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.team_members where team_id = p_team and user_id = auth.uid());
$$;
create or replace function public.is_team_reviewer(p_team uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.team_members where team_id = p_team and user_id = auth.uid()
                  and role in ('admin','manager'));
$$;

-- ---------------------------------------------------------------- RLS
alter table public.teams enable row level security;
alter table public.team_members enable row level security;
alter table public.team_tasks enable row level security;
alter table public.task_assignments enable row level security;
alter table public.task_proofs enable row level security;
revoke all on public.teams, public.team_members, public.team_tasks, public.task_assignments, public.task_proofs
  from anon, authenticated;
grant select on public.teams, public.team_members, public.team_tasks, public.task_assignments to authenticated;
-- task_proofs: every column except the AI advisory (ai_verdict, ai_reason), which reviewers read through
-- team_review_queue(). Clients must list columns (select=* is refused).
grant select (id, assignment_id, task_id, team_id, user_id, attempt_no, storage_path, note, taken_at, submitted_at,
              review_status, review_reason, reviewed_by, reviewed_at) on public.task_proofs to authenticated;

drop policy if exists teams_members_read on public.teams;
create policy teams_members_read on public.teams for select to authenticated using (public.is_team_member(id));
drop policy if exists team_members_read on public.team_members;
create policy team_members_read on public.team_members for select to authenticated using (public.is_team_member(team_id));
drop policy if exists team_tasks_read on public.team_tasks;
create policy team_tasks_read on public.team_tasks for select to authenticated using (public.is_team_member(team_id));
drop policy if exists task_assignments_read on public.task_assignments;
create policy task_assignments_read on public.task_assignments for select to authenticated using (public.is_team_member(team_id));
-- Proofs: your own (while you are in the team), or every proof in the team if you are an admin / task manager.
drop policy if exists task_proofs_read on public.task_proofs;
create policy task_proofs_read on public.task_proofs for select to authenticated
  using (public.is_team_member(team_id) and (user_id = auth.uid() or public.is_team_reviewer(team_id)));
-- No write policies: every change goes through SECURITY DEFINER functions below.

-- ---------------------------------------------------------------- internal helpers
create or replace function public._invite_code()
returns text language sql volatile as $$
  select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '')
    from generate_series(1, 8);
$$;

create or replace function public._ta_approve(p_assignment uuid, p_proof uuid, p_by uuid, p_note text)
returns public.task_assignments language plpgsql security definer set search_path = public, pg_temp as $$
declare a public.task_assignments; t public.team_tasks; v_pay int;
begin
  select * into a from public.task_assignments where id = p_assignment for update;
  if a.status <> 'review' then return a; end if;
  select * into t from public.team_tasks where id = a.task_id;
  v_pay := a.stake_held + round(a.stake_held * t.bonus_pct / 100.0)::int;
  update public.task_proofs set review_status = 'approved', review_reason = nullif(left(btrim(coalesce(p_note, '')), 200), ''),
         reviewed_by = p_by, reviewed_at = now() where id = p_proof;
  update public.task_assignments set status = 'approved', payout = v_pay, resolved_by = 'approved',
         resolved_at = now(), seen_member = false where id = p_assignment returning * into a;
  update public.profiles set nerve = nerve + v_pay where id = a.user_id;
  update public.team_members set score = score + 1 where team_id = a.team_id and user_id = a.user_id;
  return a;
end $$;

create or replace function public._ta_fail(p_assignment uuid, p_by text)
returns public.task_assignments language plpgsql security definer set search_path = public, pg_temp as $$
declare a public.task_assignments;
begin
  select * into a from public.task_assignments where id = p_assignment for update;
  if a.status not in ('offered','active','review') then return a; end if;
  update public.task_proofs set review_status = 'void', reviewed_at = now()
   where assignment_id = p_assignment and review_status = 'pending';
  update public.task_assignments set status = 'failed', payout = 0, resolved_by = p_by,
         resolved_at = now(), seen_member = false where id = p_assignment returning * into a;
  return a;   -- the held stake is simply not returned
end $$;

create or replace function public._ta_cancel(p_assignment uuid, p_by text)
returns public.task_assignments language plpgsql security definer set search_path = public, pg_temp as $$
declare a public.task_assignments;
begin
  select * into a from public.task_assignments where id = p_assignment for update;
  if a.status not in ('offered','active','review') then return a; end if;
  update public.task_proofs set review_status = 'void', reviewed_at = now()
   where assignment_id = p_assignment and review_status = 'pending';
  update public.task_assignments set status = case when p_by = 'declined' then 'declined' else 'cancelled' end,
         payout = a.stake_held, resolved_by = p_by, resolved_at = now(),
         seen_member = (p_by = 'declined') where id = p_assignment returning * into a;
  if a.stake_held > 0 then update public.profiles set nerve = nerve + a.stake_held where id = a.user_id; end if;
  return a;
end $$;

-- Record a photo that is already in storage as the next attempt (edge function + upload grace in the sweep).
create or replace function public._ta_record_proof(p_assignment uuid, p_path text, p_taken timestamptz, p_note text, p_ai text)
returns public.task_proofs language plpgsql security definer set search_path = public, pg_temp as $$
declare a public.task_assignments; p public.task_proofs;
begin
  update public.task_assignments set attempts = attempts + 1, status = 'review'
   where id = p_assignment and status = 'active' returning * into a;
  if not found then return null; end if;
  insert into public.task_proofs(assignment_id, task_id, team_id, user_id, attempt_no, storage_path, note, taken_at, ai_verdict)
  values (a.id, a.task_id, a.team_id, a.user_id, a.attempts, p_path, nullif(left(btrim(coalesce(p_note, '')), 300), ''), p_taken, p_ai)
  returning * into p;
  return p;
end $$;

-- Sweep (pg_cron every minute, and lazily from the client for the caller's own assignments):
--  * offered past deadline              -> failed (not_accepted); nothing was held
--  * active past deadline, no proof     -> failed (missed); held stake lost
--    (an upload stamped before the deadline but never recorded waits 10 min, then is recorded for review)
--  * review: never touched (no auto-approve)
create or replace function public.team_sweep(p_user uuid default null)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare r record; o record; n int := 0;
begin
  for r in select a.id from public.task_assignments a join public.team_tasks t on t.id = a.task_id
            where a.status = 'offered' and now() > t.deadline and (p_user is null or a.user_id = p_user)
            for update of a skip locked
  loop perform public._ta_fail(r.id, 'not_accepted'); n := n + 1; end loop;

  for r in select a.id, a.user_id, a.attempts, t.deadline, t.max_attempts
             from public.task_assignments a join public.team_tasks t on t.id = a.task_id
            where a.status = 'active' and now() > t.deadline and (p_user is null or a.user_id = p_user)
            for update of a skip locked
  loop
    select so.name, so.created_at into o from storage.objects so
     where so.bucket_id = 'team-proofs' and so.owner_id = r.user_id::text
       and so.name like r.user_id::text || '/' || r.id::text || '/%'
       and so.created_at <= r.deadline
       and not exists (select 1 from public.task_proofs tp where tp.storage_path = so.name)
     order by so.created_at desc limit 1;
    if found and r.attempts < r.max_attempts then
      if now() <= r.deadline + interval '10 minutes' then continue; end if;
      perform public._ta_record_proof(r.id, o.name, o.created_at, null, 'none');
    else
      perform public._ta_fail(r.id, 'missed');
    end if;
    n := n + 1;
  end loop;
  return n;
end $$;

-- ---------------------------------------------------------------- client RPCs: teams + membership
create or replace function public.create_team(p_name text)
returns public.teams language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid(); t public.teams; v_code text; i int := 0;
begin
  if v_uid is null then raise exception 'Not signed in' using errcode = '28000'; end if;
  p_name := btrim(coalesce(p_name, ''));
  if char_length(p_name) < 2 or char_length(p_name) > 60 then
    raise exception 'Team name must be 2-60 characters' using errcode = '22023'; end if;
  if (select count(*) from public.teams where owner_id = v_uid) >= 10 then
    raise exception 'You can run at most 10 teams' using errcode = '22023'; end if;
  loop
    v_code := public._invite_code(); i := i + 1;
    exit when not exists (select 1 from public.teams where invite_code = v_code) or i > 20;
  end loop;
  insert into public.teams(name, owner_id, invite_code) values (p_name, v_uid, v_code) returning * into t;
  insert into public.team_members(team_id, user_id, role) values (t.id, v_uid, 'admin');
  return t;
end $$;

-- What an invite code points at (name + size only), so the join screen can say what you are joining.
create or replace function public.peek_invite(p_code text)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('name', t.name, 'members', (select count(*) from public.team_members m where m.team_id = t.id),
                            'already_member', exists (select 1 from public.team_members m where m.team_id = t.id and m.user_id = auth.uid()),
                            'team_id', case when exists (select 1 from public.team_members m where m.team_id = t.id and m.user_id = auth.uid()) then t.id end)
    from public.teams t
   where auth.uid() is not null and t.invite_code = upper(btrim(coalesce(p_code, ''))) and t.invites_open;
$$;

create or replace function public.join_team(p_code text)
returns public.teams language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid(); t public.teams;
begin
  if v_uid is null then raise exception 'Not signed in' using errcode = '28000'; end if;
  select * into t from public.teams where invite_code = upper(btrim(coalesce(p_code, ''))) for update;
  if not found then raise exception 'Invite code not found' using errcode = '22023'; end if;
  if exists (select 1 from public.team_members where team_id = t.id and user_id = v_uid) then return t; end if;
  if not t.invites_open then raise exception 'This team is not taking new members' using errcode = '22023'; end if;
  if (select count(*) from public.team_members where team_id = t.id) >= 100 then
    raise exception 'This team is full (100 members)' using errcode = '22023'; end if;
  insert into public.team_members(team_id, user_id, role) values (t.id, v_uid, 'member');
  return t;
end $$;

create or replace function public.set_member_role(p_team uuid, p_user uuid, p_role text)
returns public.team_members language plpgsql security definer set search_path = public, pg_temp as $$
declare m public.team_members;
begin
  if public.team_role(p_team) is distinct from 'admin' then
    raise exception 'Only the team admin can change roles' using errcode = '42501'; end if;
  if p_role not in ('manager','member') then raise exception 'Role must be manager or member' using errcode = '22023'; end if;
  select * into m from public.team_members where team_id = p_team and user_id = p_user for update;
  if not found then raise exception 'Not a member of this team' using errcode = '22023'; end if;
  if m.role = 'admin' then raise exception 'The admin role cannot be changed' using errcode = '22023'; end if;
  update public.team_members set role = p_role where team_id = p_team and user_id = p_user returning * into m;
  return m;
end $$;

-- Admin removes a member: their open assignments are cancelled and any held stake is refunded.
create or replace function public.remove_member(p_team uuid, p_user uuid)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare m public.team_members; r record; n int := 0;
begin
  if public.team_role(p_team) is distinct from 'admin' then
    raise exception 'Only the team admin can remove members' using errcode = '42501'; end if;
  select * into m from public.team_members where team_id = p_team and user_id = p_user for update;
  if not found then raise exception 'Not a member of this team' using errcode = '22023'; end if;
  if m.role = 'admin' then raise exception 'The admin cannot be removed' using errcode = '22023'; end if;
  for r in select id from public.task_assignments where team_id = p_team and user_id = p_user
            and status in ('offered','active','review') loop
    perform public._ta_cancel(r.id, 'removed'); n := n + 1;
  end loop;
  delete from public.team_members where team_id = p_team and user_id = p_user;
  return n;
end $$;

-- A member leaves: open staked assignments are forfeited (failed, stake lost); unaccepted offers just close.
create or replace function public.leave_team(p_team uuid)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare v_role text := public.team_role(p_team); r record; n int := 0;
begin
  if v_role is null then raise exception 'Not a member of this team' using errcode = '22023'; end if;
  if v_role = 'admin' then raise exception 'The admin cannot leave the team' using errcode = '22023'; end if;
  for r in select id, status from public.task_assignments where team_id = p_team and user_id = auth.uid()
            and status in ('offered','active','review') loop
    if r.status = 'offered' then perform public._ta_cancel(r.id, 'left');
    else perform public._ta_fail(r.id, 'left'); end if;
    n := n + 1;
  end loop;
  delete from public.team_members where team_id = p_team and user_id = auth.uid();
  return n;
end $$;

create or replace function public.update_team_settings(p_team uuid, p_name text default null,
                                                       p_bonus_pct integer default null, p_invites_open boolean default null)
returns public.teams language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.teams;
begin
  if public.team_role(p_team) is distinct from 'admin' then
    raise exception 'Only the team admin can change settings' using errcode = '42501'; end if;
  if p_name is not null and char_length(btrim(p_name)) not between 2 and 60 then
    raise exception 'Team name must be 2-60 characters' using errcode = '22023'; end if;
  if p_bonus_pct is not null and p_bonus_pct not between 0 and 100 then
    raise exception 'Bonus must be 0-100%%' using errcode = '22023'; end if;
  update public.teams set name = coalesce(btrim(p_name), name), bonus_pct = coalesce(p_bonus_pct, bonus_pct),
         invites_open = coalesce(p_invites_open, invites_open) where id = p_team returning * into t;
  return t;
end $$;

create or replace function public.rotate_invite_code(p_team uuid)
returns public.teams language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.teams; v_code text; i int := 0;
begin
  if public.team_role(p_team) is distinct from 'admin' then
    raise exception 'Only the team admin can change the invite code' using errcode = '42501'; end if;
  loop
    v_code := public._invite_code(); i := i + 1;
    exit when not exists (select 1 from public.teams where invite_code = v_code) or i > 20;
  end loop;
  update public.teams set invite_code = v_code where id = p_team returning * into t;
  return t;
end $$;

-- ---------------------------------------------------------------- client RPCs: tasks
create or replace function public.create_team_task(p_team uuid, p_title text, p_details text, p_deadline timestamptz,
                                                   p_stake integer, p_assignees uuid[],
                                                   p_allow_resubmit boolean default false, p_max_attempts integer default 1)
returns public.team_tasks language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid(); t public.team_tasks; tm public.teams; u uuid; v_nerve int; v_name text; v_list uuid[];
begin
  if not public.is_team_reviewer(p_team) then
    raise exception 'Only the admin or a task manager can assign tasks' using errcode = '42501'; end if;
  select * into tm from public.teams where id = p_team;
  p_title := btrim(coalesce(p_title, ''));
  if char_length(p_title) < 1 or char_length(p_title) > 120 then
    raise exception 'Task title must be 1-120 characters' using errcode = '22023'; end if;
  p_details := nullif(btrim(coalesce(p_details, '')), '');
  if char_length(p_details) > 1000 then raise exception 'Details are limited to 1000 characters' using errcode = '22023'; end if;
  if p_deadline is null or p_deadline < now() + interval '14 minutes' then
    raise exception 'Deadline must be at least 15 minutes away' using errcode = '22023'; end if;
  if p_deadline > now() + interval '30 days 2 minutes' then
    raise exception 'Deadline can be at most 30 days away' using errcode = '22023'; end if;
  p_stake := coalesce(p_stake, 0);
  if p_stake < 0 or p_stake > 1000 then raise exception 'Stake must be 0-1000 Nerve' using errcode = '22023'; end if;
  p_allow_resubmit := coalesce(p_allow_resubmit, false);
  p_max_attempts := case when p_allow_resubmit then coalesce(p_max_attempts, 3) else 1 end;
  if p_max_attempts < 1 or p_max_attempts > 10 then raise exception 'Max attempts must be 1-10' using errcode = '22023'; end if;
  select array_agg(distinct x) into v_list from unnest(coalesce(p_assignees, '{}')) x where x is not null;
  if v_list is null or cardinality(v_list) = 0 then raise exception 'Pick at least one member' using errcode = '22023'; end if;
  if cardinality(v_list) > 50 then raise exception 'At most 50 members per task' using errcode = '22023'; end if;
  foreach u in array v_list loop
    select p.nerve, p.display_name into v_nerve, v_name from public.team_members m join public.profiles p on p.id = m.user_id
     where m.team_id = p_team and m.user_id = u;
    if not found then raise exception 'Everyone assigned must be in the team' using errcode = '22023'; end if;
    if p_stake > v_nerve then
      raise exception '% has % Nerve, less than the % stake', v_name, v_nerve, p_stake using errcode = '22023'; end if;
  end loop;
  insert into public.team_tasks(team_id, created_by, title, details, deadline, stake, bonus_pct, allow_resubmit, max_attempts)
  values (p_team, v_uid, p_title, p_details, p_deadline, p_stake, tm.bonus_pct, p_allow_resubmit, p_max_attempts)
  returning * into t;
  insert into public.task_assignments(task_id, team_id, user_id, code, status, accepted_at)
  select t.id, p_team, x, public._fuse_code(), case when p_stake > 0 then 'offered' else 'active' end,
         case when p_stake > 0 then null else now() end
    from unnest(v_list) x;
  return t;
end $$;

-- Member answers a staked task. Accept holds the stake; decline closes it (visible to the reviewers).
create or replace function public.respond_team_task(p_assignment uuid, p_accept boolean)
returns public.task_assignments language plpgsql security definer set search_path = public, pg_temp as $$
declare a public.task_assignments; t public.team_tasks; v_nerve int;
begin
  select * into a from public.task_assignments where id = p_assignment for update;
  if not found or a.user_id is distinct from auth.uid() or not public.is_team_member(a.team_id) then
    raise exception 'Task not found' using errcode = '42501'; end if;
  select * into t from public.team_tasks where id = a.task_id;
  if a.status <> 'offered' then raise exception 'This task is not waiting for an answer (%)', a.status using errcode = '22023'; end if;
  if now() > t.deadline then raise exception 'The deadline has passed' using errcode = '22023'; end if;
  if p_accept is not true then return public._ta_cancel(p_assignment, 'declined'); end if;
  select nerve into v_nerve from public.profiles where id = a.user_id for update;
  if t.stake > v_nerve then
    raise exception 'The stake (%) is more than your Nerve (%)', t.stake, v_nerve using errcode = '22023'; end if;
  update public.profiles set nerve = nerve - t.stake where id = a.user_id;
  update public.task_assignments set status = 'active', stake_held = t.stake, accepted_at = now()
   where id = p_assignment returning * into a;
  return a;
end $$;

create or replace function public.review_team_proof(p_proof uuid, p_approve boolean, p_reason text default null)
returns public.task_assignments language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.task_proofs; a public.task_assignments; t public.team_tasks; v_reason text := btrim(coalesce(p_reason, ''));
begin
  select * into p from public.task_proofs where id = p_proof for update;
  if not found or not public.is_team_member(p.team_id) then raise exception 'Proof not found' using errcode = '42501'; end if;
  if not public.is_team_reviewer(p.team_id) then
    raise exception 'Only the admin or a task manager can review proof' using errcode = '42501'; end if;
  if p.user_id = auth.uid() then raise exception 'You cannot review your own proof' using errcode = '42501'; end if;
  if p.review_status <> 'pending' then raise exception 'This proof was already reviewed (%)', p.review_status using errcode = '22023'; end if;
  if char_length(v_reason) > 200 then raise exception 'Reason is limited to 200 characters' using errcode = '22023'; end if;
  select * into a from public.task_assignments where id = p.assignment_id for update;
  if a.status <> 'review' then raise exception 'Nothing to review here (%)', a.status using errcode = '22023'; end if;
  if p_approve is true then return public._ta_approve(a.id, p.id, auth.uid(), v_reason); end if;
  if char_length(v_reason) < 3 then raise exception 'A rejection needs a reason' using errcode = '22023'; end if;
  update public.task_proofs set review_status = 'rejected', review_reason = v_reason, reviewed_by = auth.uid(), reviewed_at = now()
   where id = p.id;
  select * into t from public.team_tasks where id = a.task_id;
  if t.allow_resubmit and a.attempts < t.max_attempts and now() < t.deadline then
    update public.task_assignments set status = 'active', seen_member = false where id = a.id returning * into a;
    return a;
  end if;
  return public._ta_fail(a.id, 'rejected');
end $$;

-- Cancel a task: every open assignment is cancelled and held stakes are refunded.
create or replace function public.cancel_team_task(p_task uuid)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.team_tasks; r record; n int := 0;
begin
  select * into t from public.team_tasks where id = p_task for update;
  if not found or not public.is_team_member(t.team_id) then raise exception 'Task not found' using errcode = '42501'; end if;
  if not public.is_team_reviewer(t.team_id) then
    raise exception 'Only the admin or a task manager can cancel tasks' using errcode = '42501'; end if;
  if t.cancelled_at is not null then return 0; end if;
  for r in select id from public.task_assignments where task_id = p_task and status in ('offered','active','review') loop
    perform public._ta_cancel(r.id, 'cancelled'); n := n + 1;
  end loop;
  update public.team_tasks set cancelled_at = now() where id = p_task;
  return n;
end $$;

create or replace function public.sweep_my_team_tasks()
returns integer language sql security definer set search_path = public, pg_temp as $$
  select public.team_sweep(auth.uid());
$$;

create or replace function public.mark_assignment_seen(p_assignment uuid)
returns void language sql security definer set search_path = public, pg_temp as $$
  update public.task_assignments set seen_member = true
   where id = p_assignment and user_id = auth.uid() and not seen_member;
$$;

-- ---------------------------------------------------------------- client RPCs: dashboard, export, inbox
create or replace function public.team_member_stats(p_team uuid)
returns table(user_id uuid, display_name text, role text, score integer, completed bigint, failed bigint,
              pending bigint, joined_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select m.user_id, p.display_name, m.role, m.score,
         count(a.id) filter (where a.status = 'approved'),
         count(a.id) filter (where a.status = 'failed'),
         count(a.id) filter (where a.status in ('offered','active','review')),
         m.joined_at
    from public.team_members m join public.profiles p on p.id = m.user_id
    left join public.task_assignments a on a.team_id = m.team_id and a.user_id = m.user_id
   where m.team_id = p_team and public.is_team_member(p_team)
   group by m.user_id, p.display_name, m.role, m.score, m.joined_at
   order by case m.role when 'admin' then 0 when 'manager' then 1 else 2 end, m.score desc, p.display_name;
$$;

-- One row per assignment (task x member) for the coordinators' CSV export. Reviewers only.
create or replace function public.team_export_rows(p_team uuid)
returns table(task_id uuid, task_title text, task_details text, created_at timestamptz, deadline timestamptz,
              stake integer, bonus_pct integer, max_attempts integer, task_cancelled boolean,
              member text, member_id uuid, status text, attempts integer, payout integer, resolved_by text,
              resolved_at timestamptz, last_review_reason text, last_reviewed_by text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not public.is_team_reviewer(p_team) then
    raise exception 'Only the admin or a task manager can export' using errcode = '42501'; end if;
  return query
  select t.id, t.title, t.details, t.created_at, t.deadline, t.stake, t.bonus_pct, t.max_attempts, t.cancelled_at is not null,
         p.display_name, a.user_id, a.status, a.attempts, a.payout, a.resolved_by, a.resolved_at,
         lp.review_reason, rv.display_name
    from public.team_tasks t
    join public.task_assignments a on a.task_id = t.id
    join public.profiles p on p.id = a.user_id
    left join lateral (select tp.review_reason, tp.reviewed_by from public.task_proofs tp
                        where tp.assignment_id = a.id and tp.reviewed_at is not null and tp.review_status in ('approved','rejected')
                        order by tp.attempt_no desc, tp.reviewed_at desc limit 1) lp on true
    left join public.profiles rv on rv.id = lp.reviewed_by
   where t.team_id = p_team
   order by t.created_at desc, p.display_name;
end $$;

-- Reviewer queue: every proof waiting for a verdict in the team (not your own), oldest first, with the AI advisory.
create or replace function public.team_review_queue(p_team uuid)
returns table(proof_id uuid, assignment_id uuid, task_id uuid, task_title text, task_details text, code text,
              member_id uuid, member text, attempt_no integer, max_attempts integer, allow_resubmit boolean,
              deadline timestamptz, stake integer, bonus_pct integer, note text, storage_path text, taken_at timestamptz,
              submitted_at timestamptz, age_seconds integer, ai_verdict text, ai_reason text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not public.is_team_reviewer(p_team) then
    raise exception 'Only the admin or a task manager can review proof' using errcode = '42501'; end if;
  return query
  select tp.id, tp.assignment_id, t.id, t.title, t.details, a.code, tp.user_id, pr.display_name, tp.attempt_no,
         t.max_attempts, t.allow_resubmit, t.deadline, a.stake_held, t.bonus_pct, tp.note, tp.storage_path, tp.taken_at,
         tp.submitted_at, extract(epoch from now() - tp.submitted_at)::int, tp.ai_verdict, tp.ai_reason
    from public.task_proofs tp
    join public.task_assignments a on a.id = tp.assignment_id
    join public.team_tasks t on t.id = tp.task_id
    join public.profiles pr on pr.id = tp.user_id
   where tp.team_id = p_team and tp.review_status = 'pending' and tp.user_id <> auth.uid()
   order by tp.submitted_at asc;
end $$;

-- Counts for badges. to_review: proofs waiting in teams where you review (not your own).
-- todo: your staked tasks to answer + your active tasks. unseen: outcomes you have not opened yet.
create or replace function public.team_inbox()
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'to_review', (select count(*) from public.task_proofs tp join public.team_members m
                    on m.team_id = tp.team_id and m.user_id = auth.uid() and m.role in ('admin','manager')
                   where tp.review_status = 'pending' and tp.user_id <> auth.uid()),
    'to_answer', (select count(*) from public.task_assignments a where a.user_id = auth.uid() and a.status = 'offered'
                    and public.is_team_member(a.team_id)),
    'to_prove',  (select count(*) from public.task_assignments a where a.user_id = auth.uid() and a.status = 'active'
                    and public.is_team_member(a.team_id)),
    'unseen',    (select count(*) from public.task_assignments a where a.user_id = auth.uid() and not a.seen_member
                    and a.status in ('approved','failed','cancelled','active') and public.is_team_member(a.team_id)
                    and (a.status <> 'active' or exists (select 1 from public.task_proofs tp where tp.assignment_id = a.id
                                                          and tp.review_status = 'rejected'))));
$$;

-- ---------------------------------------------------------------- service-role only (edge function)
create or replace function public.submit_team_proof_internal(p_user uuid, p_assignment uuid, p_path text, p_note text)
returns public.task_proofs language plpgsql security definer set search_path = public, pg_temp as $$
declare a public.task_assignments; t public.team_tasks; v_created timestamptz; p public.task_proofs;
begin
  select * into a from public.task_assignments where id = p_assignment for update;
  if not found or a.user_id <> p_user then raise exception 'Task not found' using errcode = '42501'; end if;
  if not exists (select 1 from public.team_members where team_id = a.team_id and user_id = p_user) then
    raise exception 'Task not found' using errcode = '42501'; end if;
  select * into t from public.team_tasks where id = a.task_id;
  if exists (select 1 from public.task_proofs where storage_path = p_path) then
    raise exception 'This photo was already submitted' using errcode = '22023'; end if;
  if a.status = 'review' then raise exception 'A proof is already waiting for review' using errcode = '22023'; end if;
  if a.status <> 'active' then raise exception 'This task is not open for proof (%)', a.status using errcode = '22023'; end if;
  if a.attempts >= t.max_attempts then raise exception 'No attempts left' using errcode = '22023'; end if;
  if p_path is null or p_path not like p_user::text || '/' || p_assignment::text || '/%' then
    raise exception 'Bad proof path' using errcode = '22023'; end if;
  if p_note is not null and char_length(btrim(p_note)) > 300 then
    raise exception 'Note is limited to 300 characters' using errcode = '22023'; end if;
  select so.created_at into v_created from storage.objects so
   where so.bucket_id = 'team-proofs' and so.name = p_path and so.owner_id = p_user::text;
  if v_created is null then raise exception 'Proof photo not found' using errcode = '22023'; end if;
  if v_created > t.deadline then raise exception 'Proof arrived after the deadline' using errcode = '22023'; end if;
  p := public._ta_record_proof(p_assignment, p_path, v_created, p_note, 'pending');
  return p;
end $$;

create or replace function public.set_team_proof_ai(p_proof uuid, p_verdict text, p_reason text)
returns public.task_proofs language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.task_proofs;
begin
  if p_verdict not in ('pass','fail','unavailable') then raise exception 'bad verdict'; end if;
  update public.task_proofs set ai_verdict = p_verdict, ai_reason = left(p_reason, 500)
   where id = p_proof and ai_verdict = 'pending' returning * into p;
  return p;
end $$;

-- Storage insert policy: the assignee, still in the team, active assignment, before the deadline,
-- attempts left, and at most max_attempts objects in the folder (so unrecorded uploads can't pile up).
create or replace function public.team_upload_ok(p_name text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select auth.uid() is not null
     and split_part(p_name, '/', 1) = auth.uid()::text
     and exists (select 1 from public.task_assignments a
                   join public.team_tasks t on t.id = a.task_id
                   join public.team_members m on m.team_id = a.team_id and m.user_id = a.user_id
                  where a.id::text = split_part(p_name, '/', 2) and a.user_id = auth.uid()
                    and a.status = 'active' and now() <= t.deadline and a.attempts < t.max_attempts
                    and (select count(*) from storage.objects so where so.bucket_id = 'team-proofs'
                          and so.name like split_part(p_name, '/', 1) || '/' || split_part(p_name, '/', 2) || '/%') < t.max_attempts);
$$;

-- Storage read: your own photos while you are in the team, or any recorded proof photo in a team you review.
create or replace function public.team_photo_readable(p_name text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select auth.uid() is not null and (
    (split_part(p_name, '/', 1) = auth.uid()::text
      and exists (select 1 from public.task_assignments a where a.id::text = split_part(p_name, '/', 2)
                   and a.user_id = auth.uid() and public.is_team_member(a.team_id)))
    or exists (select 1 from public.task_proofs tp where tp.storage_path = p_name and public.is_team_reviewer(tp.team_id)));
$$;

-- ---------------------------------------------------------------- grants
revoke execute on function public._invite_code(), public._ta_approve(uuid,uuid,uuid,text), public._ta_fail(uuid,text),
  public._ta_cancel(uuid,text), public._ta_record_proof(uuid,text,timestamptz,text,text), public.team_sweep(uuid),
  public.submit_team_proof_internal(uuid,uuid,text,text), public.set_team_proof_ai(uuid,text,text),
  public.team_role(uuid), public.is_team_member(uuid), public.is_team_reviewer(uuid),
  public.create_team(text), public.peek_invite(text), public.join_team(text), public.set_member_role(uuid,uuid,text),
  public.remove_member(uuid,uuid), public.leave_team(uuid), public.update_team_settings(uuid,text,integer,boolean),
  public.rotate_invite_code(uuid),
  public.create_team_task(uuid,text,text,timestamptz,integer,uuid[],boolean,integer),
  public.respond_team_task(uuid,boolean), public.review_team_proof(uuid,boolean,text), public.cancel_team_task(uuid),
  public.sweep_my_team_tasks(), public.mark_assignment_seen(uuid), public.team_member_stats(uuid),
  public.team_export_rows(uuid), public.team_inbox(), public.team_upload_ok(text), public.team_photo_readable(text),
  public.team_review_queue(uuid)
  from public, anon, authenticated;
grant execute on function public.team_role(uuid), public.is_team_member(uuid), public.is_team_reviewer(uuid),
  public.create_team(text), public.peek_invite(text), public.join_team(text), public.set_member_role(uuid,uuid,text),
  public.remove_member(uuid,uuid), public.leave_team(uuid), public.update_team_settings(uuid,text,integer,boolean),
  public.rotate_invite_code(uuid),
  public.create_team_task(uuid,text,text,timestamptz,integer,uuid[],boolean,integer),
  public.respond_team_task(uuid,boolean), public.review_team_proof(uuid,boolean,text), public.cancel_team_task(uuid),
  public.sweep_my_team_tasks(), public.mark_assignment_seen(uuid), public.team_member_stats(uuid),
  public.team_export_rows(uuid), public.team_inbox(), public.team_upload_ok(text), public.team_photo_readable(text),
  public.team_review_queue(uuid)
  to authenticated;
grant execute on function public.submit_team_proof_internal(uuid,uuid,text,text), public.set_team_proof_ai(uuid,text,text),
  public.team_sweep(uuid) to service_role;

-- ---------------------------------------------------------------- storage: private bucket for team proofs
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('team-proofs', 'team-proofs', false, 6291456, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists team_proofs_upload on storage.objects;
create policy team_proofs_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'team-proofs' and public.team_upload_ok(name));
drop policy if exists team_proofs_read on storage.objects;
create policy team_proofs_read on storage.objects for select to authenticated
  using (bucket_id = 'team-proofs' and public.team_photo_readable(name));

-- ---------------------------------------------------------------- realtime (RLS-filtered change feed)
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                      and schemaname = 'public' and tablename = 'task_assignments') then
    alter publication supabase_realtime add table public.task_assignments;
  end if;
end $$;

-- ---------------------------------------------------------------- cron
do $$ begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'kamikaze-team-sweep';
  perform cron.schedule('kamikaze-team-sweep', '* * * * *', 'select public.team_sweep()');
end $$;
