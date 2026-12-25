-- 隨手記帳：第一步（個人帳）。所有帳目在手機上加密後才送來，這裡只存亂碼。
create table if not exists public.allowed (
  email text primary key check (email = lower(email)),
  added_at timestamptz not null default now()
);
alter table public.allowed enable row level security;
revoke all on public.allowed from anon, authenticated;

-- 只有邀請名單裡、用 Google 登入的人才算數
create or replace function public.is_allowed() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select auth.jwt()) -> 'app_metadata' ->> 'provider', '') = 'google'
     and exists (select 1 from public.allowed a where a.email = lower((select auth.jwt()) ->> 'email'));
$$;
revoke all on function public.is_allowed() from public, anon;
grant execute on function public.is_allowed() to authenticated;

-- 加密後的帳；id 是雜湊值，看不出是哪個月份
create table if not exists public.vault (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id text not null check (id ~ '^[0-9a-f]{64}$'),
  iv text not null check (length(iv) between 16 and 24),
  ct text not null check (length(ct) <= 3000000),
  rev integer not null default 1 check (rev >= 1),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);
alter table public.vault enable row level security;
revoke all on public.vault from anon, authenticated;
grant select, insert, update on public.vault to authenticated;

-- 用救援碼鎖住的鑰匙，沒有救援碼打不開
create table if not exists public.vault_keys (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  chk text not null check (length(chk) between 40 and 64),
  iv text not null check (length(iv) between 16 and 24),
  wrapped text not null check (length(wrapped) between 40 and 200),
  created_at timestamptz not null default now()
);
alter table public.vault_keys enable row level security;
revoke all on public.vault_keys from anon, authenticated;
grant select, insert on public.vault_keys to authenticated;

drop policy if exists "own rows: read" on public.vault;
create policy "own rows: read" on public.vault for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_allowed()));
drop policy if exists "own rows: add" on public.vault;
create policy "own rows: add" on public.vault for insert to authenticated
  with check (user_id = (select auth.uid()) and (select public.is_allowed()));
drop policy if exists "own rows: change" on public.vault;
create policy "own rows: change" on public.vault for update to authenticated
  using (user_id = (select auth.uid()) and (select public.is_allowed()))
  with check (user_id = (select auth.uid()) and (select public.is_allowed()));

drop policy if exists "own key: read" on public.vault_keys;
create policy "own key: read" on public.vault_keys for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_allowed()));
drop policy if exists "own key: add" on public.vault_keys;
create policy "own key: add" on public.vault_keys for insert to authenticated
  with check (user_id = (select auth.uid()) and (select public.is_allowed()));

-- 每次修改版本號只能加一，兩台裝置同時改才不會互相蓋掉
create or replace function public.vault_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if new.user_id <> old.user_id or new.id <> old.id then raise exception 'immutable'; end if;
    if new.rev <> old.rev + 1 then raise exception 'stale' using errcode = '40001'; end if;
  else
    new.rev := 1;
    if (select count(*) from public.vault v where v.user_id = new.user_id) >= 3000 then
      raise exception 'too many rows' using errcode = '53400';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
revoke all on function public.vault_guard() from public, anon, authenticated;
drop trigger if exists vault_guard on public.vault;
create trigger vault_guard before insert or update on public.vault
  for each row execute function public.vault_guard();
