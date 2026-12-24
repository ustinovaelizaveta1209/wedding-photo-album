insert into storage.buckets (id, name, public, file_size_limit)
values ('wedding', 'wedding', false, 20971520);

create table public.settings (
  id boolean primary key default true check (id),
  names text not null default 'Свадебный альбом',
  day date,
  welcome text not null default 'Поделитесь фотографиями нашего дня',
  color text not null default '#713e49' check (color ~ '^#[[:xdigit:]]{6}$'),
  cover text,
  guest_token uuid not null default gen_random_uuid(),
  gallery boolean not null default false,
  accepting boolean not null default true,
  quota bigint not null default 6000000000 check (quota > 0),
  disk_folder text not null default 'Свадебный альбом'
);
insert into public.settings default values;

create table public.photos (
  id uuid primary key,
  name text not null,
  ext text not null,
  bytes integer not null check (bytes between 1 and 20971520),
  guest_token uuid,
  created_at timestamptz not null default now(),
  state text not null default 'pending' check (state in ('pending','hidden','approved','deleted','rejected')),
  preview boolean not null default false,
  purged boolean not null default false,
  disk_path text,
  backup text not null default 'waiting' check (backup in ('waiting','copying','copied','failed','missing')),
  attempts integer not null default 0,
  retry_at timestamptz not null default now(),
  lease uuid
);
alter table public.settings enable row level security;
alter table public.photos enable row level security;
create index photos_backup on public.photos (retry_at) where state in ('hidden','approved') and backup in ('waiting','copying');

create function public.reserve_photo(p_id uuid, p_token uuid, p_name text, p_ext text, p_bytes integer)
returns setof public.photos language plpgsql set search_path = '' as $$
declare s public.settings%rowtype;
begin
  select * into s from public.settings where id for update;
  if s.guest_token <> p_token or not s.accepting then raise exception 'Uploads closed'; end if;
  if exists (select 1 from public.photos where id = p_id) then
    return query select * from public.photos where id = p_id and guest_token = p_token;
    return;
  end if;
  if (select count(*) from public.photos where created_at > now() - interval '1 minute') >= 120 then
    raise exception 'Too many uploads';
  end if;
  if coalesce((select sum(bytes) from public.photos where state in ('pending','hidden','approved')),0) + p_bytes > s.quota then
    raise exception 'Album quota exceeded';
  end if;
  return query insert into public.photos (id,name,ext,bytes,guest_token)
    values (p_id,p_name,p_ext,p_bytes,p_token) returning *;
end;
$$;

create function public.claim_backup()
returns setof public.photos language sql set search_path = '' as $$
  update public.photos
     set backup = 'copying', attempts = attempts + 1,
         lease = gen_random_uuid(), retry_at = now() + interval '10 minutes'
   where id = (
     select id from public.photos
      where state in ('hidden','approved') and backup in ('waiting','copying') and retry_at <= now()
      order by retry_at limit 1 for update skip locked
   )
   returning *;
$$;

revoke execute on function public.reserve_photo(uuid,uuid,text,text,integer) from public, anon, authenticated;
revoke execute on function public.claim_backup() from public, anon, authenticated;
grant execute on function public.reserve_photo(uuid,uuid,text,text,integer) to service_role;
grant execute on function public.claim_backup() to service_role;
