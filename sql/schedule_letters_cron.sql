-- Paytech: every 2 hours, retry signed letters that failed to reach PaySpace and expire unused links.
-- Requires pg_cron + pg_net (already enabled for the Xero morning job) and the SAME secret as that job
-- (edge secret XERO_CRON_SECRET). Replace the placeholder below with it, then run this file.

select cron.schedule(
  'letters-retry-uploads',
  '0 */2 * * *',
  $$
  select net.http_post(
    url     := 'https://vqbchnbjzqfzfkdoqhhf.supabase.co/functions/v1/letters-cron',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', 'PASTE_THE_SAME_SECRET_HERE'),
    body    := '{}'::jsonb
  );
  $$
);

-- To check it later:   select * from cron.job;
-- To stop it:          select cron.unschedule('letters-retry-uploads');
