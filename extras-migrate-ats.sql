-- One-shot fix for a database created with the first version of
-- extras-schema.sql, which gave team_ats three over/under columns that CFBD
-- does not return and omitted the two it does (games, avgCoverMargin).
--
--   npx wrangler d1 execute cfb-dashboard-db --remote --file=./extras-migrate-ats.sql
--
-- DROP is safe here and nowhere else in this repo: team_ats holds nothing but
-- a copy of a CFBD response, it is refetched by the daily cron, and no other
-- table references it. Re-run extras-schema.sql afterwards to recreate it.
DROP TABLE IF EXISTS team_ats;
