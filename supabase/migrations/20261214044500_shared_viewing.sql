-- Candidate only. No backfill. Legacy stops have no release record.
create table public.wn_viewing_links (
  device_id uuid references public.household_devices(id) on delete cascade,
  profile_id uuid references public.profiles(id) on delete cascade,
  sent_revision bigint not null,
  timer_ack_revision bigint not null default -1,
  timer_last_seen_at timestamptz,
  primary key(device_id,profile_id)
);
create table public.wn_temporary_limits (
  profile_id uuid primary key references public.profiles(id) on delete cascade,
  revision bigint not null, release_at timestamptz not null
);
alter table public.wn_viewing_links enable row level security;
alter table public.wn_temporary_limits enable row level security;
revoke all on public.wn_viewing_links,public.wn_temporary_limits from public,anon,authenticated;
grant select,insert,update,delete on public.wn_viewing_links,public.wn_temporary_limits to service_role;

create function public.wn_nightly(t timestamptz) returns timestamptz
language sql stable set search_path=public as $$
  select (local_day + time '23:59' + case when local_time >= time '23:59'
    then interval '1 day' else interval '0' end) at time zone 'America/New_York'
  from (select (t at time zone 'America/New_York')::date local_day,
               (t at time zone 'America/New_York')::time local_time) x
$$;

-- Serialize commands, rollover and handoffs per household, in parent/device/profile order.
create function public.wn_shared_resolve(p_parent uuid,p_profile uuid,p_activate boolean)
returns jsonb language plpgsql set search_path=public as $$
declare p profiles; t timestamptz;
begin
  perform 1 from parents where id=p_parent for update;
  select * into strict p from profiles where id=p_profile and parent_id=p_parent
    and archived_at is null for update;
  t:=wn_session_clock();
  if exists(select 1 from wn_temporary_limits where profile_id=p.id
      and revision=p.session_state_revision and release_at<=t) then
    if p.session_mode='once' and (p.session_parent_blocked or p.session_expires_at<=t) then
      perform wn_control_profile_session_v2(p_parent,p_profile,'disable',null);
      if p.session_parent_blocked then
        perform wn_control_profile_session_v2(p_parent,p_profile,'resume',null);
      end if;
    elsif p.session_mode='daily' and p.session_parent_blocked then
      -- Remove only the extra stop. Exhausted daily budgets still renew at 7 AM.
      update profiles set session_parent_blocked=false,session_state_revision=session_state_revision+1,
        session_updated_at=t,session_expires_at=case when daily_started then session_expires_at else null end
        where id=p.id;
    end if;
    delete from wn_temporary_limits where profile_id=p.id;
    delete from wn_viewing_links where profile_id=p.id;
  end if;
  return wn_resolve_profile_session(p_parent,p_profile,p_activate);
end $$;

create function public.wn_shared_control(p_parent uuid,p_profile uuid,p_action text,p_minutes integer,p_expected bigint)
returns jsonb language plpgsql set search_path=public as $$
declare s jsonb; t timestamptz; temporary boolean;
begin
  s:=wn_shared_resolve(p_parent,p_profile,false);
  if p_expected is distinct from (s->>'revision')::bigint then return null; end if;
  temporary:=exists(select 1 from wn_temporary_limits where profile_id=p_profile and revision=p_expected);
  s:=wn_control_profile_session_v2(p_parent,p_profile,p_action,p_minutes);
  if (s->>'revision')::bigint=p_expected then return s; end if;
  delete from wn_temporary_limits where profile_id=p_profile;
  t:=(s->>'server_now')::timestamptz;
  if ((s->>'parent_blocked')::boolean and (p_action='end' or temporary))
     or (s->>'mode'='once' and not (s->>'parent_blocked')::boolean and s->>'expires_at' is not null) then
    insert into wn_temporary_limits values(p_profile,(s->>'revision')::bigint,
      wn_nightly(greatest(t, (s->>'expires_at')::timestamptz - interval '1 microsecond')));
  end if;
  if s->>'duration_minutes' is null and not (s->>'parent_blocked')::boolean then
    delete from wn_viewing_links where profile_id=p_profile;
  end if;
  return s;
end $$;

create function public.wn_device_window(p_parent uuid,p_device uuid,p_current uuid default null)
returns jsonb language plpgsql set search_path=public as $$
declare d household_devices; src uuid; s jsonb; t timestamptz; deadline timestamptz; denied boolean:=false; active_revision bigint; receipts jsonb:='[]'::jsonb;
begin
  perform 1 from parents where id=p_parent for update;
  select * into strict d from household_devices where id=p_device and parent_id=p_parent
    and revoked_at is null and expires_at>clock_timestamp() for update;
  if p_current is not null and d.active_profile_id is distinct from p_current then
    raise exception 'Stale profile'; end if;
  for src in select profile_id from wn_viewing_links where device_id=d.id
    union select d.active_profile_id where d.active_profile_id is not null
  loop
    s:=wn_shared_resolve(p_parent,src,false);
    t:=(s->>'server_now')::timestamptz;
    if src=d.active_profile_id then active_revision:=(s->>'revision')::bigint; end if;
    if (s->>'parent_blocked')::boolean or s->>'paused_seconds' is not null
       or (s->>'duration_minutes' is not null and not (s->>'ready')::boolean and
           coalesce((s->>'expires_at')::timestamptz,t)<=t) then
      denied:=true;
    end if;
    if (s->>'parent_blocked')::boolean or (s->>'duration_minutes' is not null and not (s->>'ready')::boolean) then
      insert into wn_viewing_links(device_id,profile_id,sent_revision) values(d.id,src,(s->>'revision')::bigint)
        on conflict(device_id,profile_id) do update set sent_revision=excluded.sent_revision
        where wn_viewing_links.sent_revision<>excluded.sent_revision;
      receipts:=receipts||jsonb_build_array(jsonb_build_object('id',src,'revision',(s->>'revision')::bigint));
      deadline:=least(deadline,(s->>'expires_at')::timestamptz);
    else
      delete from wn_viewing_links where device_id=d.id and profile_id=src;
    end if;
  end loop;
  t:=wn_session_clock();
  return jsonb_build_object('allowed',not denied and (deadline is null or deadline>t),
    'expiresAt',deadline,'serverNow',t,'profileId',d.active_profile_id,'revision',active_revision,'receipts',receipts);
end $$;

-- Preserve v2's token replacement, household, PIN snapshot and revocation checks.
create function public.wn_shared_admit(p_device uuid,p_parent uuid,p_profile uuid,
 p_expected_pin_enabled boolean,p_expected_pin_hash text,p_token_hash text,p_expires timestamptz,
 p_parent_authorized boolean,p_expected_parent_pin_hash text,p_bypass_child_pin boolean)
returns uuid language plpgsql set search_path=public as $$
declare d household_devices; s jsonb;
begin
  if not (wn_device_window(p_parent,p_device)->>'allowed')::boolean then return null; end if;
  select * into strict d from household_devices where id=p_device and parent_id=p_parent;
  if d.active_profile_id is null and p_parent_authorized is not true then return null; end if;
  if p_bypass_child_pin and p_parent_authorized is not true then return null; end if;
  s:=wn_shared_resolve(p_parent,p_profile,false);
  if (s->>'parent_blocked')::boolean or s->>'paused_seconds' is not null or
    (s->>'duration_minutes' is not null and not (s->>'ready')::boolean and
     coalesce((s->>'expires_at')::timestamptz,'-infinity')<=(s->>'server_now')::timestamptz)
    then return null; end if;
  -- Delegate only the switch permission. Child PIN bypass remains independently guarded above.
  return wn_admit_device_child_session(p_device,p_parent,p_profile,p_expected_pin_enabled,
    p_expected_pin_hash,p_token_hash,p_expires,true,p_expected_parent_pin_hash,p_bypass_child_pin);
end $$;

do $$
declare fn regprocedure;
begin
  for fn in select oid::regprocedure from pg_proc where pronamespace='public'::regnamespace
    and proname in ('wn_shared_resolve','wn_shared_control','wn_device_window','wn_shared_admit','wn_nightly')
  loop
    execute format('revoke all on function %s from public,anon,authenticated',fn);
    execute format('grant execute on function %s to service_role',fn);
  end loop;
end $$;
