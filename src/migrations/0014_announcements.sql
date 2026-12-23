-- Announcements sent by the operator. A row with no `sent_at` is a preview. The image is a Telegram file id. Who
-- received it is in bot.deliveries under `announce:<id>`.
create table bot.announcements (
  id bigint generated always as identity primary key,
  html text not null,
  image_file_id text,
  buttons jsonb not null default '[]',
  audience text[] not null,
  pin boolean not null default false,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  deleted_at timestamptz
);
