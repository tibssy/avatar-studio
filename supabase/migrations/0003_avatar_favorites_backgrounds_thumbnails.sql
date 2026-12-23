-- Admin card redesign: favorites, thumbnails and uploaded background images.
-- Run after 0001_avatars.sql and 0002_avatar_appearance.sql.

alter table public.avatars
  add column if not exists is_favorite boolean not null default false,
  add column if not exists thumbnail_url text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'backgrounds',
  'backgrounds',
  true,
  10485760, -- 10 MB
  array['image/png', 'image/jpeg', 'image/webp']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'thumbnails',
  'thumbnails',
  true,
  5242880, -- 5 MB
  array['image/jpeg', 'image/png']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Public can read backgrounds" on storage.objects;
create policy "Public can read backgrounds"
  on storage.objects
  for select
  to public
  using (bucket_id = 'backgrounds');

drop policy if exists "Admins can upload backgrounds" on storage.objects;
create policy "Admins can upload backgrounds"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'backgrounds' and public.is_admin());

drop policy if exists "Admins can update backgrounds" on storage.objects;
create policy "Admins can update backgrounds"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'backgrounds' and public.is_admin())
  with check (bucket_id = 'backgrounds' and public.is_admin());

drop policy if exists "Admins can delete backgrounds" on storage.objects;
create policy "Admins can delete backgrounds"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'backgrounds' and public.is_admin());

drop policy if exists "Public can read thumbnails" on storage.objects;
create policy "Public can read thumbnails"
  on storage.objects
  for select
  to public
  using (bucket_id = 'thumbnails');

drop policy if exists "Admins can upload thumbnails" on storage.objects;
create policy "Admins can upload thumbnails"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'thumbnails' and public.is_admin());

drop policy if exists "Admins can update thumbnails" on storage.objects;
create policy "Admins can update thumbnails"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'thumbnails' and public.is_admin())
  with check (bucket_id = 'thumbnails' and public.is_admin());

drop policy if exists "Admins can delete thumbnails" on storage.objects;
create policy "Admins can delete thumbnails"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'thumbnails' and public.is_admin());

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
            'url', url,
            'background', background,
            'lighting', lighting,
            'favorite', is_favorite,
            'thumbnail_url', thumbnail_url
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
