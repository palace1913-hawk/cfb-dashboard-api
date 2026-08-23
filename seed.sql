-- Default favorite teams — already applied to the live D1 database.
-- CFBD's `school` field is expected to match these exactly; if a schedule/
-- stats route ever returns empty for one of these, double-check its `team`
-- value against a live GET /api/teams response and update here if needed
-- (e.g. CFBD may use "Sam Houston" rather than "Sam Houston State").
INSERT OR IGNORE INTO favorite_teams (team, display_name, sort_order, added_at) VALUES
 ('Alabama','Alabama Crimson Tide',0,unixepoch()),
 ('Arkansas','Arkansas Razorbacks',1,unixepoch()),
 ('Sam Houston','Sam Houston State Bearkats',2,unixepoch()),
 ('Harvard','Harvard Crimson',3,unixepoch()),
 ('SMU','SMU Mustangs',4,unixepoch()),
 ('Texas State','Texas State Bobcats',5,unixepoch()),
 ('Texas','Texas Longhorns',6,unixepoch()),
 ('Oklahoma State','Oklahoma State Cowboys',7,unixepoch()),
 ('Oklahoma','Oklahoma Sooners',8,unixepoch());
