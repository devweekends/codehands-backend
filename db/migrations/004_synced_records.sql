-- C3: the synced copy of projects, sessions, events, memory and preferences (COD-313).
-- seq only goes up, so a laptop can ask for "everything after seq N".
create sequence if not exists records_seq;

create table if not exists records (
  user_id    uuid   not null references users(id),
  kind       text   not null check (kind in ('project','session','event','memory','preference')),
  id         text   not null,
  version    bigint not null,
  deleted    boolean not null default false,
  data       jsonb  not null default '{}',
  seq        bigint not null default nextval('records_seq'),
  device_id  uuid   references devices(id),
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, id)
);

create index if not exists records_pull_idx on records(user_id, seq);
