-- Bills the agent knows about. The scheduler calls the user about the ones that are nearly due.
create table if not exists bills (
  id           bigserial primary key,
  user_id      text not null references users(id),
  payee        text not null,
  amount_cents integer not null check (amount_cents >= 0),
  due_date     date not null,
  -- where the agent learned of it: seed, email, portal
  source       text not null default 'seed',
  source_ref   text,
  status       text not null default 'open' check (status in ('open', 'paying', 'paid', 'failed', 'declined')),
  run_id       text references runs(id),
  notified_at  timestamptz,
  created_at   timestamptz not null default now(),
  unique (user_id, payee, due_date)
);
