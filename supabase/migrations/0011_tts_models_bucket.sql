-- Public TTS model/storage bucket for deployed Pages builds.
-- Model files larger than the 50 MB bucket/object limit are stored as
-- `<file>.partNNN` chunks plus a `<file>.parts.json` manifest.
-- Run after 0010_avatar_job_morph_modes.sql.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'tts-models',
  'tts-models',
  true,
  52428800, -- 50 MB per object; larger models are chunked by the workers
  array['application/octet-stream', 'application/json']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Public can read TTS model files" on storage.objects;
create policy "Public can read TTS model files"
  on storage.objects
  for select
  to public
  using (bucket_id = 'tts-models');

drop policy if exists "Admins can upload TTS model files" on storage.objects;
create policy "Admins can upload TTS model files"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'tts-models' and public.is_admin());

drop policy if exists "Admins can update TTS model files" on storage.objects;
create policy "Admins can update TTS model files"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'tts-models' and public.is_admin())
  with check (bucket_id = 'tts-models' and public.is_admin());

drop policy if exists "Admins can delete TTS model files" on storage.objects;
create policy "Admins can delete TTS model files"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'tts-models' and public.is_admin());
