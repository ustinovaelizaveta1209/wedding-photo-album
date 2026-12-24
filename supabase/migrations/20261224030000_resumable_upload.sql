insert into storage.buckets (id, name, public, file_size_limit)
values ('wedding-incoming', 'wedding-incoming', false, 41943040);
alter table public.photos add column transient boolean not null default false;
alter table public.photos drop constraint photos_bytes_check;
alter table public.photos add constraint photos_bytes_check check (
  bytes between 1 and (case when ext in ('mp4','mov') and (disk_sha256 is not null or transient)
    then 41943040 else 20971520 end)
);

create function public.reserve_temporary_media(p_id uuid,p_token uuid,p_name text,p_ext text,p_bytes integer)
returns setof public.photos language plpgsql set search_path = '' as $$
declare s public.settings%rowtype;
begin
  select * into s from public.settings where id for update;
  if s.guest_token <> p_token or not s.accepting then raise exception 'Uploads closed'; end if;
  if p_ext not in ('jpg','png','webp','heic','heif','mp4','mov')
    or p_bytes not between 1 and (case when p_ext in ('mp4','mov') then 41943040 else 20971520 end)
  then raise exception 'Invalid media'; end if;

  if exists (select 1 from public.photos where id = p_id) then
    return query select * from public.photos where id = p_id and guest_token = p_token
      and transient and ext = p_ext and bytes = p_bytes;
    return;
  end if;
  if (select count(*) from public.photos where created_at > now() - interval '1 minute') >= 120 then
    raise exception 'Too many uploads';
  end if;
  if coalesce((select sum(bytes) from public.photos where transient and not purged),0) + p_bytes > 600000000 then
    raise exception 'Temporary buffer full';
  end if;
  return query insert into public.photos (id,name,ext,bytes,guest_token,transient,disk_path)
    values (p_id,p_name,p_ext,p_bytes,p_token,true,
      'disk:/' || s.disk_folder || '/' ||
      left(regexp_replace(regexp_replace(p_name,'\.[^.]*$',''),'[[:cntrl:]/\\:*?"<>|]','_','g'),60)
      || '-' || p_id::text || '.' || p_ext)
    returning *;
end;
$$;

revoke execute on function public.reserve_temporary_media(uuid,uuid,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.reserve_temporary_media(uuid,uuid,text,text,integer) to service_role;
