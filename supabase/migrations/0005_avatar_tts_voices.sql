-- Per-avatar MediaPipe TTS engine/voice selection and PocketTTS cloned voices.
-- Run after 0001..0004.

alter table public.avatars
  add column if not exists tts_engine text not null default 'pocket',
  add column if not exists tts_voice text not null default 'alba';

create table if not exists public.pocket_voices (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9-]*$'),
  label text not null,
  url text not null,
  storage_path text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists pocket_voices_set_updated_at on public.pocket_voices;
create trigger pocket_voices_set_updated_at
  before update on public.pocket_voices
  for each row execute function public.set_updated_at();

alter table public.pocket_voices enable row level security;

drop policy if exists "Admins can manage pocket voices" on public.pocket_voices;
create policy "Admins can manage pocket voices"
  on public.pocket_voices
  for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'pocket-voices',
  'pocket-voices',
  true,
  26214400, -- 25 MB
  array['application/octet-stream', 'application/x-safetensors']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Public can read pocket voices" on storage.objects;
create policy "Public can read pocket voices"
  on storage.objects
  for select
  to public
  using (bucket_id = 'pocket-voices');

drop policy if exists "Admins can upload pocket voices" on storage.objects;
create policy "Admins can upload pocket voices"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'pocket-voices' and public.is_admin());

drop policy if exists "Admins can update pocket voices" on storage.objects;
create policy "Admins can update pocket voices"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'pocket-voices' and public.is_admin())
  with check (bucket_id = 'pocket-voices' and public.is_admin());

drop policy if exists "Admins can delete pocket voices" on storage.objects;
create policy "Admins can delete pocket voices"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'pocket-voices' and public.is_admin());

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
            'transform', transform,
            'favorite', is_favorite,
            'thumbnail_url', thumbnail_url,
            'tts', jsonb_build_object('engine', tts_engine, 'voice', tts_voice)
          )
          order by sort_order, id
        )
        from public.avatars
        where published
      ),
      '[]'::jsonb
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
  );
$$;

revoke all on function public.get_avatar_manifest() from public;
grant execute on function public.get_avatar_manifest() to anon, authenticated;
