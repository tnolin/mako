-- The Telegram message of a sent delivery, so that its card can be edited. edit_due is set when the card changed
-- after it was sent.
alter table bot.deliveries
  add column message_id bigint,
  add column sent_photo boolean,
  add column edit_due boolean not null default false;
create index deliveries_edit_due on bot.deliveries (chat_id, sent_at) where edit_due;
