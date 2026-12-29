-- Run as a superuser after both schemas exist. The bot reads only the indexer relations granted here.
grant usage on schema indexer to mako;
grant select on indexer.events, indexer.cursors to mako;
-- /stats: hourly pool totals and daily NFT totals (ink-indexer 0.14.0).
grant select on indexer.v4_pools, indexer.v4_pool_hours_all, indexer.nft_days to mako;
-- The NFT card's OpenSea item read and the trending list spend the indexer's shared request budget.
-- EXECUTE only: the functions are security definer, and the budget table stays out of reach.
grant execute on function indexer.opensea_take(int), indexer.opensea_block(int) to mako;
