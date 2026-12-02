-- Email and password accounts next to GitHub ones: new columns, and GitHub fields become optional.
alter table users add column if not exists name text;
alter table users add column if not exists email text;
alter table users add column if not exists password_hash text;
alter table users alter column github_id drop not null;
alter table users alter column github_login drop not null;
update users set name = github_login where name is null and github_login is not null;
create unique index if not exists users_email_unique_idx
  on users (lower(email)) where email is not null;
