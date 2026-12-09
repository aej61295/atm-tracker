-- ATM & Rent Tracker: one table holds every entry. Each row belongs to the signed-in family account,
-- and row-level security means no other account can read or change it.
create table if not exists public.tracker_items (
  owner      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id         text not null,
  data       jsonb not null,
  updated_at bigint not null,          -- when the phone made the change (ms)
  deleted    boolean not null default false,
  server_at  timestamptz not null default now(),
  primary key (owner, id)
);
create index if not exists tracker_items_pull on public.tracker_items (owner, server_at);

-- Stamp the server time on every write, and never let an older edit overwrite a newer one.
create or replace function public.tracker_items_stamp() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and new.updated_at < old.updated_at then
    return null;
  end if;
  new.server_at := clock_timestamp();
  return new;
end $$;
drop trigger if exists tracker_items_stamp on public.tracker_items;
create trigger tracker_items_stamp before insert or update on public.tracker_items
  for each row execute function public.tracker_items_stamp();

grant select, insert, update on public.tracker_items to authenticated;
alter table public.tracker_items enable row level security;
drop policy if exists "family owns its rows" on public.tracker_items;
create policy "family owns its rows" on public.tracker_items
  for all to authenticated
  using (owner = (select auth.uid()))
  with check (owner = (select auth.uid()));
