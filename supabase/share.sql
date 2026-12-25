-- 隨手記帳：第二步（共同帳本、邀請、開通申請）
-- 這些資料表不直接開放，全部透過下面的函式進出，每個函式都會先檢查「你是誰、能不能做」。
-- 帳目、帳本名稱、暱稱都是加密後的亂碼；資料庫看得到的是：信箱、誰在哪一本、誰在什麼時候改了哪一筆。

alter table public.allowed add column if not exists admin boolean not null default false;
alter table public.allowed add column if not exists off boolean not null default false;

create or replace function public.is_allowed() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select auth.jwt()) -> 'app_metadata' ->> 'provider', '') = 'google'
     and exists (select 1 from public.allowed a where a.email = lower((select auth.jwt()) ->> 'email') and not a.off);
$$;

create table if not exists public.people (
  user_id uuid primary key references auth.users (id) on delete cascade,
  email text not null unique,
  pub text not null check (length(pub) between 80 and 200),
  at timestamptz not null default now()
);
create table if not exists public.groups (
  id uuid primary key,
  owner uuid not null references auth.users (id),
  iv text not null, ct text not null check (length(ct) <= 2000),
  rev integer not null default 1,
  seq bigint not null default 0,
  arch boolean not null default false,
  gone_at timestamptz,
  at timestamptz not null default now()
);
create table if not exists public.group_members (
  gid uuid not null references public.groups (id) on delete cascade,
  uid uuid not null references auth.users (id) on delete cascade,
  k jsonb, iv text, ct text check (length(ct) <= 2000),
  at timestamptz not null default now(),
  left_at timestamptz,
  primary key (gid, uid)
);
create index if not exists group_members_uid on public.group_members (uid);
create table if not exists public.group_invites (
  gid uuid not null references public.groups (id) on delete cascade,
  email text not null check (email = lower(email)),
  by_uid uuid not null references auth.users (id) on delete cascade,
  k jsonb,
  at timestamptz not null default now(),
  primary key (gid, email)
);
create index if not exists group_invites_email on public.group_invites (email);
create table if not exists public.group_entries (
  gid uuid not null references public.groups (id) on delete cascade,
  id text not null check (id ~ '^[A-Za-z0-9_-]{1,40}$'),
  author uuid not null,
  iv text not null, ct text not null check (length(ct) <= 200000),
  rev integer not null default 1,
  seq bigint not null,
  del timestamptz,
  gone boolean not null default false,
  primary key (gid, id)
);
create index if not exists group_entries_seq on public.group_entries (gid, seq);
create table if not exists public.group_log (
  n bigint generated always as identity primary key,
  gid uuid not null references public.groups (id) on delete cascade,
  at timestamptz not null default now(),
  actor uuid not null, kind text not null,
  eid text, iv text, ct text, oiv text, oct text, who uuid
);
create index if not exists group_log_gid on public.group_log (gid, n);
create table if not exists public.group_copies (
  gid uuid not null,
  uid uuid not null references auth.users (id) on delete cascade,
  iv text not null, ct text not null, k jsonb not null, data jsonb not null,
  until timestamptz not null,
  primary key (gid, uid)
);
create table if not exists public.requests (
  email text primary key check (email = lower(email)),
  by_uid uuid not null references auth.users (id) on delete cascade,
  no boolean not null default false,
  at timestamptz not null default now()
);

do $$ declare t text; begin
  foreach t in array array['people','groups','group_members','group_invites','group_entries','group_log','group_copies','requests'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
  end loop;
end $$;

-- 內部用：確認身分
create or replace function public.lg__me() returns uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_allowed() then raise exception 'no access'; end if;
  return auth.uid();
end $$;
create or replace function public.lg__mail() returns text
language sql stable set search_path = '' as $$ select lower((select auth.jwt()) ->> 'email') $$;
create or replace function public.lg__admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select public.is_allowed() and exists (select 1 from public.allowed a where a.email = public.lg__mail() and a.admin and not a.off);
$$;
-- 內部用：鎖住這本帳並確認是成員。所有修改都排隊，序號才不會跳號
create or replace function public.lg__lock(p_gid uuid, p_open boolean) returns public.groups
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me(); g public.groups;
begin
  select * into g from public.groups where id = p_gid for update;
  if not found or not exists (select 1 from public.group_members m where m.gid = p_gid and m.uid = u and m.left_at is null) then
    raise exception 'denied'; end if;
  if p_open and (g.arch or g.gone_at is not null) then raise exception 'closed'; end if;
  return g;
end $$;
create or replace function public.lg__own(p_gid uuid, p_open boolean) returns public.groups
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__lock(p_gid, p_open);
begin
  if g.owner <> auth.uid() then raise exception 'denied'; end if;
  return g;
end $$;
create or replace function public.lg__key(p jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
begin
  if p is null or jsonb_typeof(p) <> 'object' or length(p::text) > 700
     or p ->> 'p' is null or p ->> 'iv' is null or p ->> 'ct' is null then raise exception 'bad key'; end if;
  return p;
end $$;

-- 登記自己的公開鑰匙（只能登記一次，之後不能被換掉）
create or replace function public.lg_me(p_pub text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me();
begin
  delete from public.people p where p.email = public.lg__mail() and p.user_id <> u;
  insert into public.people (user_id, email, pub) values (u, public.lg__mail(), p_pub)
    on conflict (user_id) do update set email = excluded.email;
  if (select p.pub from public.people p where p.user_id = u) <> p_pub then raise exception 'other key'; end if;
end $$;

create or replace function public.lg_sync() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me(); mail text := public.lg__mail(); ad boolean := public.lg__admin();
begin
  delete from public.groups g where g.gone_at < now() - interval '7 days'
    and exists (select 1 from public.group_members m where m.gid = g.id and m.uid = u);
  delete from public.group_copies c where c.until < now();
  return jsonb_build_object(
    'admin', ad,
    'asks', case when ad then (select count(*) from public.requests r where not r.no) else 0 end,
    'groups', coalesce((select jsonb_agg(jsonb_build_object(
        'id', g.id, 'owner', g.owner, 'iv', g.iv, 'ct', g.ct, 'rev', g.rev, 'seq', g.seq, 'arch', g.arch, 'gone', g.gone_at, 'k', me.k,
        'mem', (select jsonb_agg(jsonb_build_object('u', m.uid, 'iv', m.iv, 'ct', m.ct, 'key', m.k is not null, 'at', m.at, 'left', m.left_at,
                  'email', case when g.owner = u or m.uid = u then p.email end,
                  'pub', case when m.k is null and m.left_at is null then p.pub end) order by m.at, m.uid)
                from public.group_members m left join public.people p on p.user_id = m.uid where m.gid = g.id),
        'inv', case when g.owner = u then coalesce((select jsonb_agg(jsonb_build_object('email', i.email, 'at', i.at,
                  'st', case when exists (select 1 from public.allowed a where a.email = i.email and not a.off) then 'wait'
                             when exists (select 1 from public.requests r where r.email = i.email and not r.no) then 'ask' else 'no' end) order by i.at)
                from public.group_invites i where i.gid = g.id), '[]'::jsonb) else '[]'::jsonb end) order by g.at, g.id)
      from public.groups g join public.group_members me on me.gid = g.id and me.uid = u and me.left_at is null), '[]'::jsonb),
    'inv', coalesce((select jsonb_agg(jsonb_build_object('gid', i.gid, 'from', p.email, 'k', i.k, 'iv', g.iv, 'ct', g.ct, 'at', i.at) order by i.at)
      from public.group_invites i join public.groups g on g.id = i.gid and g.gone_at is null left join public.people p on p.user_id = i.by_uid
      where i.email = mail), '[]'::jsonb),
    'copies', coalesce((select jsonb_agg(jsonb_build_object('gid', c.gid, 'iv', c.iv, 'ct', c.ct, 'k', c.k, 'until', c.until) order by c.until)
      from public.group_copies c where c.uid = u), '[]'::jsonb));
end $$;

create or replace function public.lg_new(p_gid uuid, p_iv text, p_ct text, p_k jsonb, p_miv text, p_mct text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me();
begin
  if not exists (select 1 from public.people p where p.user_id = u) then raise exception 'denied'; end if;
  if (select count(*) from public.groups g where g.owner = u) >= 30 then raise exception 'too many'; end if;
  insert into public.groups (id, owner, iv, ct) values (p_gid, u, p_iv, p_ct);
  insert into public.group_members (gid, uid, k, iv, ct) values (p_gid, u, public.lg__key(p_k), p_miv, p_mct);
end $$;

create or replace function public.lg_edit(p_gid uuid, p_iv text, p_ct text, p_rev integer) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__own(p_gid, false);
begin
  if g.rev <> p_rev then raise exception 'stale'; end if;
  update public.groups set iv = p_iv, ct = p_ct, rev = rev + 1 where id = p_gid;
  insert into public.group_log (gid, actor, kind, iv, ct, oiv, oct) values (p_gid, auth.uid(), 'name', p_iv, p_ct, g.iv, g.ct);
end $$;

create or replace function public.lg_state(p_gid uuid, p_to text) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__own(p_gid, false);
begin
  if p_to = 'arch' then update public.groups set arch = true where id = p_gid;
  elsif p_to = 'open' then update public.groups set arch = false where id = p_gid;
  elsif p_to = 'gone' then update public.groups set gone_at = coalesce(gone_at, now()) where id = p_gid;
  elsif p_to = 'back' then update public.groups set gone_at = null where id = p_gid;
  else raise exception 'bad'; end if;
  insert into public.group_log (gid, actor, kind) values (p_gid, auth.uid(), p_to);
end $$;

-- 暱稱和頭像：只能改自己的，成員才解得開
create or replace function public.lg_nick(p_gid uuid, p_iv text, p_ct text) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__lock(p_gid, false);
begin
  update public.group_members set iv = p_iv, ct = p_ct where gid = p_gid and uid = auth.uid();
end $$;

-- 邀請。對方還不能登入時回 closed；p_ask = true 就同時送出開通申請
create or replace function public.lg_invite(p_gid uuid, p_email text, p_ask boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__own(p_gid, true); u uuid := auth.uid(); m text := lower(trim(p_email)); ok boolean;
begin
  if m !~ '^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,20}$' then return jsonb_build_object('s', 'bad'); end if;
  if m = public.lg__mail() then return jsonb_build_object('s', 'self'); end if;
  if exists (select 1 from public.group_members x join public.people p on p.user_id = x.uid where x.gid = p_gid and x.left_at is null and p.email = m) then
    return jsonb_build_object('s', 'member'); end if;
  if (select count(*) from public.group_invites i where i.gid = p_gid) + (select count(*) from public.group_members x where x.gid = p_gid and x.left_at is null) >= 20
     and not exists (select 1 from public.group_invites i where i.gid = p_gid and i.email = m) then return jsonb_build_object('s', 'full'); end if;
  ok := exists (select 1 from public.allowed a where a.email = m and not a.off);
  if not ok then
    if exists (select 1 from public.requests r where r.email = m and r.no) then return jsonb_build_object('s', 'no'); end if;
    if not p_ask then return jsonb_build_object('s', 'closed'); end if;
    if (select count(*) from public.requests r where r.by_uid = u and not r.no) >= 10 then return jsonb_build_object('s', 'full'); end if;
    insert into public.requests (email, by_uid) values (m, u) on conflict (email) do nothing;
  end if;
  insert into public.group_invites (gid, email, by_uid) values (p_gid, m, u) on conflict (gid, email) do nothing;
  return (select jsonb_build_object('s', case when ok then 'ok' else 'asked' end, 'uid', p.user_id, 'pub', p.pub)
          from (select 1) z left join public.people p on p.email = m and ok);
end $$;
create or replace function public.lg_invite_key(p_gid uuid, p_email text, p_k jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__own(p_gid, true);
begin
  update public.group_invites set k = public.lg__key(p_k) where gid = p_gid and email = lower(trim(p_email));
end $$;
create or replace function public.lg_uninvite(p_gid uuid, p_email text) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__own(p_gid, false);
begin
  delete from public.group_invites where gid = p_gid and email = lower(trim(p_email));
  delete from public.requests r where r.email = lower(trim(p_email)) and not r.no and r.by_uid = auth.uid()
    and not exists (select 1 from public.group_invites i where i.email = r.email);
end $$;

-- 被邀請的人自己決定
create or replace function public.lg_answer(p_gid uuid, p_yes boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me(); i public.group_invites; g public.groups;
begin
  select * into g from public.groups where id = p_gid for update;
  delete from public.group_invites x where x.gid = p_gid and x.email = public.lg__mail() returning * into i;
  if i.gid is null then raise exception 'denied'; end if;
  if not p_yes then return; end if;
  if g.gone_at is not null or not exists (select 1 from public.people p where p.user_id = u) then raise exception 'closed'; end if;
  insert into public.group_members (gid, uid, k) values (p_gid, u, i.k)
    on conflict (gid, uid) do update set k = excluded.k, at = now(), left_at = null, iv = null, ct = null;
  insert into public.group_log (gid, actor, kind) values (p_gid, u, 'join');
end $$;

-- 已經有鑰匙的成員，把鑰匙交給剛加入的人（用對方的公開鑰匙鎖好，資料庫打不開）
create or replace function public.lg_give(p_gid uuid, p_uid uuid, p_k jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__lock(p_gid, false);
begin
  if not exists (select 1 from public.group_members m where m.gid = p_gid and m.uid = auth.uid() and m.k is not null) then raise exception 'denied'; end if;
  update public.group_members set k = public.lg__key(p_k) where gid = p_gid and uid = p_uid and k is null and left_at is null;
end $$;

-- 離開或移除：先替他留一份當下的帳，7 天內可以帶走
create or replace function public.lg_leave(p_gid uuid, p_uid uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__lock(p_gid, false); u uuid := auth.uid(); m public.group_members;
begin
  if p_uid = g.owner or (p_uid <> u and g.owner <> u) then raise exception 'denied'; end if;
  select * into m from public.group_members x where x.gid = p_gid and x.uid = p_uid and x.left_at is null;
  if not found then raise exception 'denied'; end if;
  if m.k is not null then
    insert into public.group_copies (gid, uid, iv, ct, k, data, until) values (p_gid, p_uid, g.iv, g.ct, m.k, jsonb_build_object(
      'e', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'u', e.author, 'iv', e.iv, 'ct', e.ct)) from public.group_entries e where e.gid = p_gid and e.del is null and not e.gone), '[]'::jsonb),
      'm', (select jsonb_agg(jsonb_build_object('u', x.uid, 'iv', x.iv, 'ct', x.ct)) from public.group_members x where x.gid = p_gid)), now() + interval '7 days')
    on conflict (gid, uid) do update set iv = excluded.iv, ct = excluded.ct, k = excluded.k, data = excluded.data, until = excluded.until;
  end if;
  update public.group_members set left_at = now(), k = null where gid = p_gid and uid = p_uid;
  insert into public.group_log (gid, actor, kind, who) values (p_gid, u, case when p_uid = u then 'leave' else 'kick' end, p_uid);
end $$;
create or replace function public.lg_owner(p_gid uuid, p_uid uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__own(p_gid, false);
begin
  if g.gone_at is not null or not exists (select 1 from public.group_members m where m.gid = p_gid and m.uid = p_uid and m.left_at is null and m.k is not null) then raise exception 'denied'; end if;
  update public.groups set owner = p_uid where id = p_gid;
  insert into public.group_log (gid, actor, kind, who) values (p_gid, auth.uid(), 'own', p_uid);
end $$;

-- 記帳、修改、刪除、救回。只有記那筆的人和建立者能改；rev 對不上就退回，避免互相蓋掉
create or replace function public.lg_put(p_gid uuid, p_rows jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__lock(p_gid, true); u uuid := auth.uid(); r jsonb; c public.group_entries; s bigint := g.seq; d boolean; kd text;
begin
  if not exists (select 1 from public.group_members m where m.gid = p_gid and m.uid = u and m.k is not null) then raise exception 'denied'; end if;
  if jsonb_array_length(p_rows) > 300 then raise exception 'too many'; end if;
  if (select count(*) from public.group_entries e where e.gid = p_gid) + jsonb_array_length(p_rows) > 30000 then raise exception 'too many'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    if length(r ->> 'iv') <> 16 or coalesce(length(r ->> 'ct'), 0) < 20 then raise exception 'bad'; end if;
    d := coalesce((r ->> 'del')::boolean, false); s := s + 1;
    select * into c from public.group_entries e where e.gid = p_gid and e.id = r ->> 'id';
    if not found then
      if (r ->> 'rev')::integer <> 0 or d then raise exception 'stale'; end if;
      insert into public.group_entries (gid, id, author, iv, ct, seq) values (p_gid, r ->> 'id', u, r ->> 'iv', r ->> 'ct', s);
      kd := 'add';
    else
      if c.author <> u and g.owner <> u then raise exception 'denied'; end if;
      if c.rev <> (r ->> 'rev')::integer then raise exception 'stale'; end if;
      kd := case when c.gone then 'add' when d and c.del is null then 'del' when not d and c.del is not null then 'back' else 'edit' end;
      update public.group_entries set iv = r ->> 'iv', ct = r ->> 'ct', rev = c.rev + 1, seq = s, gone = false,
        author = case when c.gone then u else c.author end, del = case when d then coalesce(c.del, now()) end
        where gid = p_gid and id = c.id;
    end if;
    insert into public.group_log (gid, actor, kind, eid, iv, ct, oiv, oct)
      values (p_gid, u, kd, r ->> 'id', r ->> 'iv', r ->> 'ct', case when kd = 'edit' then c.iv end, case when kd = 'edit' then c.ct end);
  end loop;
  update public.groups set seq = s where id = p_gid;
  delete from public.group_log l where l.gid = p_gid and l.n <= (select x.n from public.group_log x where x.gid = p_gid order by x.n desc offset 500 limit 1);
end $$;
-- 永遠刪除：內容清空，紀錄裡的內容也一起清掉
create or replace function public.lg_purge(p_gid uuid, p_ids text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__lock(p_gid, true); u uuid := auth.uid(); i text; s bigint := g.seq;
begin
  foreach i in array p_ids loop
    update public.group_entries e set iv = '', ct = '', gone = true, del = null, rev = e.rev + 1, seq = s + 1
      where e.gid = p_gid and e.id = i and e.del is not null and (e.author = u or g.owner = u or e.del < now() - interval '7 days');
    if found then s := s + 1; update public.group_log l set iv = null, ct = null, oiv = null, oct = null where l.gid = p_gid and l.eid = i; end if;
  end loop;
  update public.groups set seq = s where id = p_gid;
end $$;

create or replace function public.lg_pull(p_gid uuid, p_after bigint) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare u uuid := public.lg__me();
begin
  if not exists (select 1 from public.group_members m where m.gid = p_gid and m.uid = u and m.left_at is null) then raise exception 'denied'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'u', e.author, 'iv', e.iv, 'ct', e.ct, 'rev', e.rev, 'seq', e.seq, 'del', e.del, 'gone', e.gone) order by e.seq)
    from (select * from public.group_entries x where x.gid = p_gid and x.seq > p_after order by x.seq limit 500) e), '[]'::jsonb);
end $$;
create or replace function public.lg_log(p_gid uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare u uuid := public.lg__me();
begin
  if not exists (select 1 from public.group_members m where m.gid = p_gid and m.uid = u and m.left_at is null) then raise exception 'denied'; end if;
  return coalesce((select jsonb_agg(to_jsonb(l) - 'gid' order by l.n desc) from (select * from public.group_log x where x.gid = p_gid order by x.n desc limit 200) l), '[]'::jsonb);
end $$;
create or replace function public.lg_copy(p_gid uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select c.data from public.group_copies c where c.gid = p_gid and c.uid = public.lg__me() and c.until > now();
$$;
create or replace function public.lg_copy_drop(p_gid uuid) returns void
language sql security definer set search_path = '' as $$
  delete from public.group_copies c where c.gid = p_gid and c.uid = public.lg__me();
$$;

-- 還沒開通的人自己申請。p_send = false 只看目前狀態
create or replace function public.lg_ask(p_send boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); m text := public.lg__mail();
begin
  if u is null or m is null or coalesce((select auth.jwt()) -> 'app_metadata' ->> 'provider', '') <> 'google' then raise exception 'no access'; end if;
  if public.is_allowed() then return 'ok'; end if;
  if exists (select 1 from public.allowed a where a.email = m and a.off) then return 'no'; end if;
  if exists (select 1 from public.requests r where r.email = m) then
    return (select case when r.no then 'no' else 'ask' end from public.requests r where r.email = m); end if;
  if not p_send then return 'new'; end if;
  lock table public.requests in share row exclusive mode;
  if (select count(*) from public.requests r where r.by_uid not in (select p.user_id from public.people p) and not r.no) >= 50 then return 'full'; end if;
  insert into public.requests (email, by_uid) values (m, u) on conflict (email) do nothing;
  return 'ask';
end $$;

-- 管理者：只能決定誰能登入，看不到任何帳
create or replace function public.lg_users() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.lg__admin() then raise exception 'denied'; end if;
  return jsonb_build_object(
    'asks', coalesce((select jsonb_agg(jsonb_build_object('email', r.email, 'by', p.email, 'at', r.at, 'no', r.no) order by r.at) from public.requests r left join public.people p on p.user_id = r.by_uid), '[]'::jsonb),
    'users', coalesce((select jsonb_agg(jsonb_build_object('email', a.email, 'admin', a.admin, 'off', a.off, 'in', p.user_id is not null) order by a.added_at, a.email) from public.allowed a left join public.people p on p.email = a.email), '[]'::jsonb));
end $$;
create or replace function public.lg_user(p_email text, p_to text) returns void
language plpgsql security definer set search_path = '' as $$
declare m text := lower(trim(p_email));
begin
  if not public.lg__admin() then raise exception 'denied'; end if;
  if m !~ '^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,20}$' then raise exception 'bad'; end if;
  if exists (select 1 from public.allowed a where a.email = m and a.admin) then raise exception 'denied'; end if;
  if p_to = 'on' then
    insert into public.allowed (email) values (m) on conflict (email) do update set off = false;
    delete from public.requests r where r.email = m;
  elsif p_to = 'off' then update public.allowed set off = true where email = m;
  elsif p_to = 'no' then update public.requests set no = true where email = m;
  else raise exception 'bad'; end if;
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as s, p.proname as n from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'lg\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.s);
    if f.n not like 'lg\_\_%' then execute format('grant execute on function %s to authenticated', f.s); end if;
  end loop;
end $$;
