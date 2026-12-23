-- Avatar Studio — Supabase schema for the static admin page + dynamic manifest.
-- Run once in the Supabase SQL Editor (or `supabase db push`).

-- ------------------------------------------------------------------ tables

create table if not exists public.avatars (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9-]*$'),
  label text not null,
  subtitle text not null default '',
  url text not null,
  storage_path text,
  is_default boolean not null default false,
  published boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- At most one row may be the default avatar.
create unique index if not exists avatars_single_default_idx
  on public.avatars ((is_default)) where is_default;

create table if not exists public.admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

-- ----------------------------------------------------------------- helpers

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.admins where user_id = auth.uid()
  );
$$;

revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to anon, authenticated;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists avatars_set_updated_at on public.avatars;
create trigger avatars_set_updated_at
  before update on public.avatars
  for each row execute function public.set_updated_at();

-- -------------------------------------------------------------------- RLS

alter table public.avatars enable row level security;
alter table public.admins enable row level security;

drop policy if exists "Public can read published avatars" on public.avatars;
create policy "Public can read published avatars"
  on public.avatars
  for select
  using (published);

drop policy if exists "Admins can manage avatars" on public.avatars;
create policy "Admins can manage avatars"
  on public.avatars
  for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- admins table has RLS enabled and no public policies: only service_role or
-- SQL Editor can manage admin membership.

-- ---------------------------------------------------------------- manifest

-- Public manifest consumed by the lab. Returns:
-- { "default": "<id>", "avatars": [{ id, label, subtitle, url }, ...] }
create or replace function public.get_avatar_manifest()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'default', coalesce(
      (select id from public.avatars where published and is_default order by sort_order, id limit 1),
      (select id from public.avatars where published order by sort_order, id limit 1),
      ''
    ),
    'avatars', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'id', id,
            'label', label,
            'subtitle', subtitle,
            'url', url
          )
          order by sort_order, id
        )
        from public.avatars
        where published
      ),
      '[]'::jsonb
    )
  );
$$;

revoke all on function public.get_avatar_manifest() from public;
grant execute on function public.get_avatar_manifest() to anon, authenticated;

-- Atomic default switch for the admin page.
create or replace function public.set_default_avatar(avatar_id text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'not authorized';
  end if;
  if not exists (select 1 from public.avatars where id = avatar_id) then
    raise exception 'avatar not found: %', avatar_id;
  end if;
  update public.avatars set is_default = false where is_default and id <> avatar_id;
  update public.avatars set is_default = true where id = avatar_id;
end;
$$;

revoke all on function public.set_default_avatar(text) from public;
grant execute on function public.set_default_avatar(text) to authenticated;

-- ---------------------------------------------------------------- storage

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'avatars',
  'avatars',
  true,
  26214400, -- 25 MB
  array['application/zip', 'application/x-zip-compressed', 'application/octet-stream']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Public can read avatar files" on storage.objects;
create policy "Public can read avatar files"
  on storage.objects
  for select
  to public
  using (bucket_id = 'avatars');

drop policy if exists "Admins can upload avatar files" on storage.objects;
create policy "Admins can upload avatar files"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'avatars' and public.is_admin());

drop policy if exists "Admins can update avatar files" on storage.objects;
create policy "Admins can update avatar files"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'avatars' and public.is_admin())
  with check (bucket_id = 'avatars' and public.is_admin());

drop policy if exists "Admins can delete avatar files" on storage.objects;
create policy "Admins can delete avatar files"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'avatars' and public.is_admin());

-- --------------------------------------------------------------- admin note
-- After creating the admin user in Authentication → Users, grant access with:
--   insert into public.admins (user_id)
--   select id from auth.users where email = 'your-admin-email@example.com'
--   on conflict do nothing;
