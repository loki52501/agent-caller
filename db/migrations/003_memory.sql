-- What the talking model remembers about a user, and the conversation so far.
create table if not exists memories (
  user_id    text not null references users(id),
  kind       text not null check (kind in ('preference', 'fact', 'task')),
  key        text not null,
  value      text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, key)
);

create table if not exists chat_turns (
  id      bigserial primary key,
  user_id text not null references users(id),
  role    text not null check (role in ('user', 'agent')),
  channel text not null,
  text    text not null,
  at      timestamptz not null default now()
);
create index if not exists chat_turns_user_id on chat_turns (user_id, id desc);
