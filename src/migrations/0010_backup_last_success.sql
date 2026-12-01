-- Seeds the time of the last good backup so the health check has a value from the first start. A time already on record stays.
insert into bot.state (key, value) values ('backup:last_success', extract(epoch from now())::bigint::text) on conflict (key) do nothing;
