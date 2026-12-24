alter table public.photos drop constraint photos_bytes_check;
alter table public.photos add constraint photos_bytes_check
  check (bytes between 1 and (case when ext in ('mp4','mov') and disk_sha256 is not null
    then 41943040 else 20971520 end));

create or replace function public.reserve_disk_photo(
  p_id uuid, p_token uuid, p_name text, p_ext text, p_bytes integer, p_sha256 text
)
returns setof public.photos language plpgsql set search_path = '' as $$
declare s public.settings%rowtype;
begin
  select * into s from public.settings where id for update;
  if s.guest_token <> p_token or not s.accepting then raise exception 'Uploads closed'; end if;
  if p_sha256 !~ '^[a-f0-9]{64}$'
    or p_ext not in ('jpg','png','webp','heic','heif','mp4','mov')
    or p_bytes not between 1 and (case when p_ext in ('mp4','mov') then 41943040 else 20971520 end)
  then
    raise exception 'Invalid media';
  end if;
  if exists (select 1 from public.photos where id = p_id) then
    return query select * from public.photos
      where id = p_id and guest_token = p_token and disk_sha256 = p_sha256;
    return;
  end if;
  if (select count(*) from public.photos where created_at > now() - interval '1 minute') >= 120 then
    raise exception 'Too many uploads';
  end if;
  return query insert into public.photos (id,name,ext,bytes,guest_token,disk_path,disk_sha256)
    values (p_id,p_name,p_ext,p_bytes,p_token,
      'disk:/' || s.disk_folder || '/' ||
      left(regexp_replace(regexp_replace(p_name,'\.[^.]*$',''),'[[:cntrl:]/\\:*?"<>|]','_','g'),60)
      || '-' || p_id::text || '.' || p_ext,p_sha256)
    returning *;
end;
$$;
