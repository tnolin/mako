-- Wallets whose owners have posted them publicly, with the owner's X handle. /kol adds and removes rows.
create table if not exists bot.known_wallets (
  address text primary key check (address ~ '^0x[0-9a-f]{40}$'),
  -- The check lets the renderer put the handle into HTML and a URL as stored.
  x_handle text not null check (x_handle ~ '^[A-Za-z0-9_]{1,15}$'),
  added_at timestamptz not null default now()
);
