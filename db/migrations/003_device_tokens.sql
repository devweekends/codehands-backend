-- C3: one token per laptop (COD-313). Only the hash is stored; revoked_at turns a laptop off.
alter table devices add column if not exists token_hash text;
alter table devices add column if not exists revoked_at timestamptz;

create unique index if not exists devices_token_hash_idx
  on devices(token_hash) where token_hash is not null;
create index if not exists devices_user_idx on devices(user_id);
