-- Tokens on no supported launchpad that someone watches or mutes, so lists and buttons can name them. No user data.
create table bot.dex_tokens (
  address text primary key,
  name text not null,
  ticker text not null,
  image_url text,
  links jsonb not null default '[]',
  created_at timestamptz not null default now()
);
