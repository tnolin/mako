-- The name and ticker each verified address goes by, which cards of other addresses are compared with.
alter table bot.verified add column name text, add column ticker text;
