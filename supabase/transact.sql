-- ATM & Rent Tracker: keeps TransAct's numbers straight, and sends "money added" alerts.
-- Run after schema.sql, in the Supabase SQL Editor. Safe to run again.
--
-- 1. Every cash reading is kept (id "r|YYYY-MM|loc"), so a load that is missing from TransAct's list can be seen.
-- 2. The first reading on the 1st (New York time) becomes that ATM's balance on the 1st. TransAct's own "beginning
--    balance" is not used: its days end in the afternoon and skip holidays, so it belongs to another day.
-- 3. A new load tells the other phones, through the "notify" function (supabase/functions/notify).

create or replace function public.tracker_now_reading() returns trigger language plpgsql security definer set search_path = '' as $$
declare
  ms bigint; ny timestamp; m text; loc text := new.data->>'loc'; c bigint; rec jsonb; list jsonb; stamp bigint;
begin
  if new.deleted or new.data->>'k' is distinct from 'now' then return null; end if;
  ms := (new.data->>'asOf')::numeric::bigint; c := (new.data->>'cents')::bigint;
  if ms is null or c is null or loc is null then return null; end if;
  ny := to_timestamp(ms / 1000.0) at time zone 'America/New_York'; m := to_char(ny, 'YYYY-MM');
  stamp := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  rec := jsonb_build_array(ms, c) || case when jsonb_typeof(new.data->'out') = 'number' then jsonb_build_array(new.data->'out') else '[]'::jsonb end;

  select t.data->'list' into list from public.tracker_items t where t.owner = new.owner and t.id = 'r|' || m || '|' || loc for update;
  if not exists (select 1 from jsonb_array_elements(coalesce(list, '[]'::jsonb)) e where (e->>0)::numeric = ms) then
    insert into public.tracker_items as t (owner, id, data, updated_at)
    values (new.owner, 'r|' || m || '|' || loc, jsonb_build_object('k', 'read', 'ym', m, 'loc', loc, 'u', stamp, 'list', jsonb_build_array(rec)), stamp)
    on conflict (owner, id) do update set deleted = false, updated_at = greatest(stamp, t.updated_at + 1),
      data = jsonb_build_object('k', 'read', 'ym', m, 'loc', loc, 'u', greatest(stamp, t.updated_at + 1), 'list', coalesce(t.data->'list', '[]'::jsonb) || jsonb_build_array(rec));
  end if;

  if extract(day from ny) = 1 then   -- never over a balance that is already there
    insert into public.tracker_items as t (owner, id, data, updated_at)
    values (new.owner, 's|' || m || '|' || loc, jsonb_build_object('k', 'start', 'ym', m, 'loc', loc, 'cents', c, 'asOf', ms, 'src', 'transact', 'u', stamp), stamp)
    on conflict (owner, id) do update set data = excluded.data || jsonb_build_object('u', greatest(stamp, t.updated_at + 1)), deleted = false, updated_at = greatest(stamp, t.updated_at + 1)
      where t.deleted or t.data->>'cents' is null;
  end if;
  return null;
end $$;
drop trigger if exists tracker_now_reading on public.tracker_items;
create trigger tracker_now_reading after insert or update on public.tracker_items
  for each row when (new.id like 'n|%') execute function public.tracker_now_reading();

-- The mail script used to write the balance for the 1st from "beginning balance" (see 2). Only a phone, or the reading
-- above, may write it now. The script has no signed-in user.
create or replace function public.tracker_start_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if auth.uid() is null and current_setting('request.headers', true) is not null and new.data->>'src' is distinct from 'transact' then return null; end if;
  return new;
end $$;
drop trigger if exists tracker_start_guard on public.tracker_items;
create trigger tracker_start_guard before insert or update on public.tracker_items
  for each row when (new.id like 's|%') execute function public.tracker_start_guard();

-- ---------- alerts ----------
create extension if not exists pg_net;
create table if not exists public.push_subs (
  endpoint text primary key,
  owner    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  p256dh   text not null,
  auth     text not null,
  dev      text,
  made_at  timestamptz not null default now()
);
alter table public.push_subs enable row level security;
grant select, insert, update, delete on public.push_subs to authenticated;
grant select, delete on public.push_subs to service_role;
drop policy if exists "family owns its phones" on public.push_subs;
create policy "family owns its phones" on public.push_subs for all to authenticated
  using (owner = (select auth.uid())) with check (owner = (select auth.uid()));

-- One row: the alert keys (the function makes them the first time) and the password between this database and the function.
create table if not exists public.push_conf (
  id        int primary key default 1 check (id = 1),
  hook      text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  url       text not null default 'https://nfmaycvawpatamuedkpm.supabase.co/functions/v1/notify',
  vapid     jsonb
);
insert into public.push_conf (id) values (1) on conflict do nothing;
alter table public.push_conf enable row level security;   -- no policy: phones can't read it
revoke all on public.push_conf from anon, authenticated;
grant select, update on public.push_conf to service_role;
grant select on public.tracker_items to service_role;

create or replace function public.tracker_load_alert() returns trigger language plpgsql security definer set search_path = '' as $$
declare p public.push_conf;
begin
  -- a problem with alerts must never stop an entry from being saved
  begin
    if new.deleted or new.data->>'type' is distinct from 'in' then return null; end if;
    if to_date((new.data->>'ym') || '-' || (new.data->>'day'), 'YYYY-MM-DD') < (now() at time zone 'America/New_York')::date - 4 then return null; end if;   -- old entries coming back from a backup
    if not exists (select 1 from public.push_subs s where s.owner = new.owner) then return null; end if;
    select * into p from public.push_conf where id = 1;
    perform net.http_post(url := p.url, body := jsonb_build_object('action', 'load', 'owner', new.owner, 'id', new.id),
      headers := jsonb_build_object('content-type', 'application/json', 'x-hook', p.hook));
  exception when others then raise warning 'load alert: %', sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists tracker_load_alert on public.tracker_items;
create trigger tracker_load_alert after insert on public.tracker_items
  for each row when (new.data->>'k' = 'atm') execute function public.tracker_load_alert();
revoke execute on function public.tracker_now_reading(), public.tracker_start_guard(), public.tracker_load_alert() from public, anon, authenticated;
