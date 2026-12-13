-- Each user gets their own browser identity in Notte: a profile (saved logins and cookies),
-- a vault (site passwords that Notte types in, so no model sees them) and a persona
-- (the agent's own email and phone for sign-ups and one-time codes). Only the ids live here.
alter table users add column if not exists notte_profile_id text;
alter table users add column if not exists notte_vault_id text;
alter table users add column if not exists notte_persona_id text;
