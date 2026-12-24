-- Requires pg_cron, pg_net and two Vault secrets documented in README.
select cron.schedule(
  'wedding-photo-backup',
  '10 seconds',
  $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'wedding_backup_endpoint'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets
        where name = 'wedding_backup_worker_secret')
    ),
    body := '{"action":"backup"}'::jsonb,
    timeout_milliseconds := 55000
  );
  $job$
);
