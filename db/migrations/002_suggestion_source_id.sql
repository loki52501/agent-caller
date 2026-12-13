-- Lets the improvement loop pull the same traceroot signal or benchmark failure
-- twice without creating a second suggestion.
alter table suggestions add column if not exists external_id text;
create unique index if not exists suggestions_source_external on suggestions (source, external_id);
