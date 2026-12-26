-- New rows start with every feed alert off, and a switch a row lacks is read from those defaults. Stored rows get
-- the previous default written into each feed switch they lack: every token alert on, and the All collections
-- alerts on in DMs. Groups and channels had those off, which is still the default.
do $$
declare
  a text;
begin
  update bot.users set settings = jsonb_set(settings, '{alerts}', '{}')
    where jsonb_typeof(settings -> 'alerts') is distinct from 'object';
  update bot.chats set settings = jsonb_set(settings, '{alerts}', '{}')
    where jsonb_typeof(settings -> 'alerts') is distinct from 'object';
  foreach a in array array['new', 'bonding', 'pumping', 'bonded', 'devsell', 'big',
                           'upcoming', 'mintstart', 'minted', 'soldout', 'launch'] loop
    update bot.users
      set settings = jsonb_set(settings, array['alerts', a],
        case when jsonb_typeof(settings #> array['alerts', a]) = 'object'
          then settings #> array['alerts', a] else '{}' end || '{"on": true}')
      where jsonb_typeof(settings #> array['alerts', a, 'on']) is distinct from 'boolean';
  end loop;
  foreach a in array array['new', 'bonding', 'pumping', 'bonded', 'devsell', 'big'] loop
    update bot.chats
      set settings = jsonb_set(settings, array['alerts', a],
        case when jsonb_typeof(settings #> array['alerts', a]) = 'object'
          then settings #> array['alerts', a] else '{}' end || '{"on": true}')
      where jsonb_typeof(settings #> array['alerts', a, 'on']) is distinct from 'boolean';
  end loop;
end $$;
