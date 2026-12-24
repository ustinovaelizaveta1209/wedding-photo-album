alter table public.photos add column disk_progress smallint not null default 0
  check (disk_progress between 0 and 100);
