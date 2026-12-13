-- Invites and phone checks for registration.
-- An invite is a single-use token tied to one phone number. Only its hash is stored.
create table if not exists invites (
  id          bigserial primary key,
  token_hash  text not null unique,
  phone       text not null,
  invited_by  text references users(id),
  expires_at  timestamptz not null,
  used_at     timestamptz,
  created_at  timestamptz not null default now()
);

-- A code texted to the phone proves the person registering holds it. Only its hash is stored.
create table if not exists phone_checks (
  invite_id   bigint primary key references invites(id),
  code_hash   text not null,
  expires_at  timestamptz not null,
  tries       integer not null default 0
);

-- A one-time code that links a Telegram chat to an account: the user sends it to the bot.
create table if not exists telegram_links (
  code_hash   text primary key,
  user_id     text not null references users(id),
  expires_at  timestamptz not null,
  used_at     timestamptz
);
