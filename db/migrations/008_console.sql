-- For the monitoring console: where to watch a run's browser, and settings the owner can change at runtime.
alter table runs add column if not exists viewer_url text;
alter table runs add column if not exists replay_url text;

create table if not exists settings (
  key        text primary key,
  value      text not null,
  updated_at timestamptz not null default now()
);
