-- Launches announced by name before they have a contract address. `token` and `nft` are set when the address is
-- confirmed; `live_at` is the first confirmation. The image is a Telegram file id.
create table bot.upcoming (
  slug text primary key,
  name text not null,
  description text,
  image_file_id text,
  x_url text not null,
  website text,
  announcement_url text,
  token text,
  nft text,
  created_at timestamptz not null default now(),
  live_at timestamptz
);

-- A watch belongs to one user or to one chat. A user's rows go with the user; `chat_id` has no foreign key,
-- like bot.nft_watches, because chat rows are soft-removed.
create table bot.upcoming_watches (
  id bigserial primary key,
  slug text not null references bot.upcoming (slug) on delete cascade,
  user_id bigint references bot.users (id) on delete cascade,
  chat_id bigint,
  created_at timestamptz not null default now(),
  check ((user_id is null) <> (chat_id is null))
);
create unique index upcoming_watches_user on bot.upcoming_watches (slug, user_id) where user_id is not null;
create unique index upcoming_watches_chat on bot.upcoming_watches (slug, chat_id) where chat_id is not null;
create index upcoming_watches_user_id on bot.upcoming_watches (user_id) where user_id is not null;
create index upcoming_watches_chat_id on bot.upcoming_watches (chat_id) where chat_id is not null;

-- The watchers a confirmed launch was sent to. Confirm turns each upcoming watch into normal token and NFT watches
-- and deletes it; `made_token` and `made_nft` record which of those watches Confirm created, so a correction can
-- remove them from the wrong address without touching watches the person made themselves.
create table bot.upcoming_followers (
  id bigserial primary key,
  slug text not null references bot.upcoming (slug) on delete cascade,
  user_id bigint references bot.users (id) on delete cascade,
  chat_id bigint,
  made_token boolean not null default false,
  made_nft boolean not null default false,
  check ((user_id is null) <> (chat_id is null))
);
create unique index upcoming_followers_user on bot.upcoming_followers (slug, user_id) where user_id is not null;
create unique index upcoming_followers_chat on bot.upcoming_followers (slug, chat_id) where chat_id is not null;
