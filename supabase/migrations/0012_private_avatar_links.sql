-- Private avatar share links.
--
-- Published avatars stay in the public `avatars`, `backgrounds` and
-- `thumbnails` buckets and remain listed in `get_avatar_manifest()`.
-- Unpublished avatars are hidden from the manifest and their assets live in
-- the private `avatar-private` bucket under `<share_token>/<filename>`.
-- Anyone with the share token can resolve the avatar and mint short-lived
-- signed URLs for its exact files; admins can revoke the link by clearing
-- `share_token`.
--
-- Run after 0011_tts_models_bucket.sql.

alter table public.avatars
  add column if not exists share_token text,
  add column if not exists background_path text,
  add column if not exists thumbnail_path text;

create unique index if not exists avatars_share_token_key
  on public.avatars (share_token)
  where share_token is not null;

-- Backfill object paths for existing published avatars so admins/editors can
-- address assets without relying on stale public URLs.
update public.avatars
set background_path = substring(background->>'url' from '/storage/v1/object/public/backgrounds/([^?]+)')
where background_path is null
  and background->>'mode' = 'image'
  and background->>'url' ~ '/storage/v1/object/public/backgrounds/';

update public.avatars
set thumbnail_path = substring(thumbnail_url from '/storage/v1/object/public/thumbnails/([^?]+)')
where thumbnail_path is null
  and thumbnail_url ~ '/storage/v1/object/public/thumbnails/';

-- Private bucket for unpublished avatar assets.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'avatar-private',
  'avatar-private',
  false,
  26214400, -- 25 MB
  array[
    'application/zip',
    'application/x-zip-compressed',
    'application/octet-stream',
    'image/png',
    'image/jpeg',
    'image/webp'
  ]
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

-- Only admins can upload/change/delete private avatar assets.
drop policy if exists "Admins can read private avatar files" on storage.objects;
create policy "Admins can read private avatar files"
  on storage.objects
  for select
  to authenticated
  using (bucket_id = 'avatar-private' and public.is_admin());

drop policy if exists "Admins can upload private avatar files" on storage.objects;
create policy "Admins can upload private avatar files"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'avatar-private' and public.is_admin());

drop policy if exists "Admins can update private avatar files" on storage.objects;
create policy "Admins can update private avatar files"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'avatar-private' and public.is_admin())
  with check (bucket_id = 'avatar-private' and public.is_admin());

drop policy if exists "Admins can delete private avatar files" on storage.objects;
create policy "Admins can delete private avatar files"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'avatar-private' and public.is_admin());

-- Storage SELECT helper used by the signing endpoint. The object name starts
-- with the bearer token and must match one of the hidden avatar's exact asset
-- paths; revoking/rotating share_token immediately stops new signatures.
create or replace function public.can_read_shared_avatar_asset(bucket_name text, object_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select bucket_name = 'avatar-private'
    and exists (
      select 1
      from public.avatars a
      where not a.published
        and a.share_token is not null
        and split_part(object_name, '/', 1) = a.share_token
        and (
          object_name = a.storage_path
          or object_name = a.background_path
          or object_name = a.thumbnail_path
        )
    );
$$;

revoke all on function public.can_read_shared_avatar_asset(text, text) from public;
grant execute on function public.can_read_shared_avatar_asset(text, text) to anon, authenticated;

drop policy if exists "Shared links can read private avatar files" on storage.objects;
create policy "Shared links can read private avatar files"
  on storage.objects
  for select
  to anon, authenticated
  using (bucket_id = 'avatar-private' and public.can_read_shared_avatar_asset(bucket_id, name));

-- Resolve an unlisted avatar by its bearer token. Returns the same manifest
-- shape as get_avatar_manifest() with one avatar, plus private asset paths that
-- the caller signs through the Storage API (RLS checks can_read_shared_avatar_asset).
create or replace function public.get_shared_avatar(share_token_input text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'default', a.id,
    'avatars', jsonb_build_array(
      jsonb_build_object(
        'id', a.id,
        'label', a.label,
        'subtitle', a.subtitle,
        'url', coalesce(a.url, ''),
        'assetPath', a.storage_path,
        'backgroundPath', a.background_path,
        'thumbnailPath', a.thumbnail_path,
        'background', a.background,
        'lighting', a.lighting,
        'transform', a.transform,
        'favorite', a.is_favorite,
        'thumbnail_url', a.thumbnail_url,
        'tts', jsonb_build_object('engine', a.tts_engine, 'voice', a.tts_voice)
      )
    ),
    'pocketVoices', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object('id', id, 'label', label, 'url', url)
          order by label, id
        )
        from public.pocket_voices
      ),
      '[]'::jsonb
    )
  )
  from public.avatars a
  where a.share_token = nullif(trim(share_token_input), '')
    and not a.published
  limit 1;
$$;

revoke all on function public.get_shared_avatar(text) from public;
grant execute on function public.get_shared_avatar(text) to anon, authenticated;
