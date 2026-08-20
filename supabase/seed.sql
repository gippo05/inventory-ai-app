insert into public.platform_health (id, status)
values ('sprint-0', 'ready')
on conflict (id) do update set status = excluded.status;
