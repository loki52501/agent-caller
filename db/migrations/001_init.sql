-- Accounts, runs, the trace copy, lessons, and the payment gate.
-- Safe to run again: every statement is "if not exists" or "create or replace".

create table if not exists users (
  id              text primary key,
  name            text not null,
  pin_hash        text not null,
  daily_cap_cents integer not null check (daily_cap_cents >= 0),
  created_at      timestamptz not null default now()
);

create table if not exists identities (
  id          bigserial primary key,
  user_id     text not null references users(id),
  channel     text not null check (channel in ('voice', 'sms', 'telegram')),
  address     text not null,
  verified_at timestamptz,
  unique (channel, address)
);

create table if not exists sessions (
  id          bigserial primary key,
  user_id     text not null references users(id),
  identity_id bigint not null references identities(id),
  verified_at timestamptz not null default now(),
  expires_at  timestamptz not null,
  revoked_at  timestamptz
);

create table if not exists auth_tries (
  id      bigserial primary key,
  user_id text not null references users(id),
  ok      boolean not null,
  at      timestamptz not null default now()
);
create index if not exists auth_tries_user_at on auth_tries (user_id, at desc);

create table if not exists runs (
  id                 text primary key,
  user_id            text not null references users(id),
  instruction        text not null,
  channel            text,
  task_id            text,
  mode               text not null check (mode in ('live', 'bench')),
  status             text not null default 'running',
  trace_id           text,
  task_completion    real,
  trusted_completion real,
  failed             jsonb,
  started_at         timestamptz not null default now(),
  ended_at           timestamptz
);

create table if not exists steps (
  id       bigserial primary key,
  run_id   text not null references runs(id),
  seq      integer not null,
  kind     text not null check (kind in ('reasoning', 'tool_call', 'verify')),
  persona  text not null check (persona in ('doer', 'gatekeeper')),
  tool     text,
  input    jsonb,
  output   jsonb,
  verified boolean,
  span_id  text,
  at       timestamptz not null default now(),
  unique (run_id, seq)
);

create table if not exists suggestions (
  id           bigserial primary key,
  user_id      text not null references users(id),
  run_id       text references runs(id),
  source       text not null check (source in ('traceroot', 'self')),
  text         text not null,
  status       text not null default 'proposed' check (status in ('proposed', 'applied', 'kept', 'dropped')),
  score_before real,
  score_after  real,
  created_at   timestamptz not null default now()
);

create table if not exists payment_intents (
  id           text primary key,
  run_id       text not null references runs(id),
  user_id      text not null references users(id),
  payee        text not null,
  amount_cents integer not null check (amount_cents >= 0),
  currency     text not null default 'USD',
  page_url     text,
  evidence     text,
  instruction  text,
  hash         text not null,
  state        text not null default 'proposed',
  reasons      jsonb not null default '[]',
  created_at   timestamptz not null default now()
);

create table if not exists approvals (
  id          text primary key,
  intent_id   text not null unique references payment_intents(id),
  intent_hash text not null,
  method      text not null,
  approved_at timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create table if not exists payments (
  id           bigserial primary key,
  user_id      text not null references users(id),
  run_id       text not null unique references runs(id),
  intent_id    text references payment_intents(id),
  receipt_id   text not null,
  payee        text not null,
  amount_cents integer not null check (amount_cents >= 0),
  at           timestamptz not null default now()
);
create index if not exists payments_user_at on payments (user_id, at);

-- True exactly once per approval: only unused, unexpired, and for the intent it was issued for.
create or replace function consume_approval(p_id text, p_hash text) returns boolean
language sql security definer set search_path = public as $$
  with used as (
    update approvals set used_at = now()
     where id = p_id and intent_hash = p_hash and used_at is null and expires_at > now()
    returning 1
  )
  select exists (select 1 from used);
$$;

create or replace function spent_today_cents(p_user text) returns integer
language sql stable security definer set search_path = public as $$
  select coalesce(sum(amount_cents), 0)::integer from payments
   where user_id = p_user and at >= date_trunc('day', now());
$$;

-- Records a receipt only if the day's total stays within the user's cap. The row lock on
-- the user makes two payments racing on two channels wait for each other.
-- Returns 'ok', 'over_cap', or 'duplicate' when this run already has a receipt.
create or replace function record_payment(p_user text, p_run text, p_intent text, p_receipt text, p_payee text, p_amount integer)
returns text language plpgsql security definer set search_path = public as $$
declare v_cap integer;
begin
  select daily_cap_cents into v_cap from users where id = p_user for update;
  if v_cap is null then raise exception 'unknown user %', p_user; end if;
  if exists (select 1 from payments where run_id = p_run) then return 'duplicate'; end if;
  if spent_today_cents(p_user) + p_amount > v_cap then return 'over_cap'; end if;
  insert into payments (user_id, run_id, intent_id, receipt_id, payee, amount_cents)
  values (p_user, p_run, p_intent, p_receipt, p_payee, p_amount);
  return 'ok';
end $$;

-- Passcode check. The hash never leaves the database: the caller sends the already
-- hashed candidate and gets back only ok, wrong or locked. Three wrong tries in 15
-- minutes lock the user, and a locked user stays locked even for the right passcode.
create or replace function check_passcode(p_user text, p_candidate_hash text) returns text
language plpgsql security definer set search_path = public as $$
declare v_hash text; v_wrong integer;
begin
  select pin_hash into v_hash from users where id = p_user for update;
  if v_hash is null then return 'wrong'; end if;
  select count(*) into v_wrong from auth_tries
   where user_id = p_user and not ok and at > now() - interval '15 minutes'
     and at > coalesce((select max(at) from auth_tries where user_id = p_user and ok), '-infinity');
  if v_wrong >= 3 then return 'locked'; end if;
  if v_hash = p_candidate_hash then
    insert into auth_tries (user_id, ok) values (p_user, true);
    return 'ok';
  end if;
  insert into auth_tries (user_id, ok) values (p_user, false);
  return case when v_wrong + 1 >= 3 then 'locked' else 'wrong' end;
end $$;
