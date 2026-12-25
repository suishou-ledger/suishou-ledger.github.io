-- 隨手記帳：刪除帳號、每週備份、用量。要在 schema、share、push、split 之後執行
create extension if not exists pg_cron;
begin;
-- 成員刪除帳號後，那一列（加密過的暱稱）留著，其他人才看得到舊帳是誰記的
alter table public.group_members drop constraint if exists group_members_uid_fkey;

-- 備份：整份留在資料庫裡，內容和原本一樣是加密過的
create table if not exists public.backups (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  auto boolean not null, n integer not null default 0, bytes bigint not null default 0
);
create table if not exists public.backup_rows (
  bid bigint not null references public.backups (id) on delete cascade,
  i integer not null, t text not null, r jsonb not null,
  primary key (bid, i)
);
do $$ declare t text; begin
  foreach t in array array['backups','backup_rows'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
  end loop;
end $$;

create or replace function public.lg__bk_tables() returns text[]
language sql immutable set search_path = '' as $$ select array['allowed','people','vault_keys','vault','groups','group_members','group_entries'] $$;
create or replace function public.lg__bk_run(p_auto boolean) returns bigint
language plpgsql security definer set search_path = '' as $$
declare b bigint; t text; c integer := 0; k integer;
begin
  insert into public.backups (auto) values (p_auto) returning id into b;
  foreach t in array public.lg__bk_tables() loop
    execute format('insert into public.backup_rows (bid, i, t, r) select $1, $2 + row_number() over ()::integer, $3, to_jsonb(x) from public.%I x', t) using b, c, t;
    get diagnostics k = row_count; c := c + k;
  end loop;
  update public.backups set n = c, bytes = coalesce((select sum(pg_column_size(x.r)) from public.backup_rows x where x.bid = b), 0) where id = b;
  -- 每週的留 4 份，自己按的留 1 份。資料庫快滿時只留最新的
  delete from public.backups x where x.auto = p_auto and x.id not in (select y.id from public.backups y where y.auto = p_auto order by y.id desc
    limit case when not p_auto or pg_database_size(current_database()) > 300 * 1024 * 1024 then 1 else 4 end);
  return b;
end $$;
-- 救回：p_over = false 只補回不見的；true 連改過的也回到備份當時。只能在資料庫後台執行
create or replace function public.lg__bk_restore(p_bid bigint, p_over boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t text; pk text; st text; k integer; o jsonb := '{}'; w text;
begin
  if not exists (select 1 from public.backups b where b.id = p_bid) then raise exception 'no backup'; end if;
  alter table public.vault disable trigger vault_guard;
  foreach t in array public.lg__bk_tables() loop
    select string_agg(quote_ident(a.attname), ', ' order by array_position(c.conkey, a.attnum)) into pk from pg_catalog.pg_constraint c
      join pg_catalog.pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey) where c.conrelid = format('public.%I', t)::regclass and c.contype = 'p';
    select string_agg(format('%1$I = excluded.%1$I', a.attname), ', ') into st from pg_catalog.pg_attribute a where a.attrelid = format('public.%I', t)::regclass and a.attnum > 0 and not a.attisdropped;
    -- 已經刪除帳號的人不救回來
    w := case t when 'people' then 'exists (select 1 from auth.users u where u.id = x.user_id)' when 'vault' then 'exists (select 1 from auth.users u where u.id = x.user_id)'
      when 'vault_keys' then 'exists (select 1 from auth.users u where u.id = x.user_id)' when 'groups' then 'exists (select 1 from auth.users u where u.id = x.owner)'
      when 'group_members' then 'exists (select 1 from public.groups g where g.id = x.gid)' when 'group_entries' then 'exists (select 1 from public.groups g where g.id = x.gid)' else 'true' end;
    execute format('insert into public.%1$I select x.* from public.backup_rows b cross join lateral jsonb_populate_record(null::public.%1$I, b.r) x where b.bid = $1 and b.t = %1$L and %2$s on conflict %3$s', t, w,
      case when p_over then format('(%s) do update set %s', pk, st) else 'do nothing' end) using p_bid;
    get diagnostics k = row_count; o := o || jsonb_build_object(t, k);
  end loop;
  alter table public.vault enable trigger vault_guard;
  -- 序號要往前跳，開著的手機才會重新抓
  if p_over then
    update public.group_entries e set seq = z.s from (select x.gid, x.id, g.seq + 100000 + row_number() over (partition by x.gid order by x.seq) as s from public.group_entries x join public.groups g on g.id = x.gid) z
      where e.gid = z.gid and e.id = z.id;
    update public.groups g set seq = coalesce((select max(e.seq) from public.group_entries e where e.gid = g.id), g.seq);
  end if;
  return o;
end $$;

-- 管理者：看備份和用量、立刻備份、下載一份
create or replace function public.lg_health() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.lg__admin() then raise exception 'denied'; end if;
  return jsonb_build_object('db', pg_database_size(current_database()), 'max', 500 * 1024 * 1024::bigint,
    'users', (select count(*) from public.people), 'last', (select max(b.at) from public.backups b),
    'list', coalesce((select jsonb_agg(jsonb_build_object('id', b.id, 'at', b.at, 'auto', b.auto, 'n', b.n, 'bytes', b.bytes) order by b.id desc) from public.backups b), '[]'::jsonb));
end $$;
create or replace function public.lg_backup() returns bigint
language plpgsql security definer set search_path = '' as $$
begin
  if not public.lg__admin() then raise exception 'denied'; end if;
  return public.lg__bk_run(false);
end $$;
create or replace function public.lg_backup_get(p_bid bigint, p_after integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.lg__admin() then raise exception 'denied'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('i', x.i, 't', x.t, 'r', x.r) order by x.i)
    from (select * from public.backup_rows y where y.bid = p_bid and y.i > p_after order by y.i limit 200) x), '[]'::jsonb);
end $$;

-- 刪除自己的帳號。還有別人一起記的帳本或活動，要先轉交或刪除；回傳還沒處理的
create or replace function public.lg_bye(p_go boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me(); mail text := public.lg__mail(); l jsonb; g record; x uuid; d uuid[];
begin
  if public.lg__admin() then return jsonb_build_object('s', 'admin'); end if;
  if p_go then perform 1 from public.groups q where q.owner = u or exists (select 1 from public.group_members m where m.gid = q.id and m.uid = u) order by q.id for update; end if;
  select jsonb_agg(q.id order by q.at, q.id) into l from public.groups q where q.owner = u and q.gone_at is null
    and exists (select 1 from public.group_members m where m.gid = q.id and m.uid <> u and m.left_at is null);
  if l is not null then return jsonb_build_object('s', 'own', 'l', l); end if;
  if not p_go then return jsonb_build_object('s', 'ok'); end if;
  -- 已經刪除、還在 7 天內的：交給其他成員，他們才能救回或帶走
  for g in select q.id from public.groups q where q.owner = u loop
    select m.uid into x from public.group_members m where m.gid = g.id and m.uid <> u and m.left_at is null and m.k is not null order by m.at limit 1;
    if x is null then d := array_append(d, g.id); else update public.groups set owner = x where id = g.id; end if;
  end loop;
  delete from public.groups q where q.id = any (d);
  insert into public.group_log (gid, actor, kind, who) select m.gid, u, 'leave', u from public.group_members m where m.uid = u and m.left_at is null;
  update public.group_members set left_at = coalesce(left_at, now()), k = null, seat = null where uid = u;
  delete from public.group_invites i where i.email = mail;
  delete from public.requests r where r.email = mail or r.by_uid = u;
  -- 備份裡屬於他的也一起清掉
  delete from public.backup_rows b where b.t in ('vault', 'vault_keys', 'people') and b.r ->> 'user_id' = u::text
    or b.t = 'allowed' and b.r ->> 'email' = mail
    or b.t = 'groups' and b.r ->> 'id' = any (d::text[]) or b.t in ('group_members', 'group_entries') and b.r ->> 'gid' = any (d::text[]);
  update public.backup_rows b set r = b.r || jsonb_build_object('k', null, 'seat', null, 'left_at', now()) where b.t = 'group_members' and b.r ->> 'uid' = u::text;
  delete from public.allowed a where a.email = mail;
  delete from auth.users z where z.id = u;
  return jsonb_build_object('s', 'done');
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as s, p.proname as n from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and (p.proname like 'lg\_\_bk\_%' or p.proname in ('lg_health', 'lg_backup', 'lg_backup_get', 'lg_bye')) loop
    execute format('revoke all on function %s from public, anon, authenticated', f.s);
    if f.n not like 'lg\_\_%' then execute format('grant execute on function %s to authenticated', f.s); end if;
  end loop;
end $$;
commit;
-- 每週日台灣時間 03:23 自動備份
select cron.schedule('ledger-backup', '23 19 * * 6', 'select public.lg__bk_run(true)');
