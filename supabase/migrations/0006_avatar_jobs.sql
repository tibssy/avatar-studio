-- Web-queued portrait-to-avatar creation jobs.
--
-- Admins upload a portrait to the private `portraits` bucket and insert a
-- queued row here from Avatar Studio. A local worker (scripts/avatar-worker.mjs)
-- claims queued jobs, runs the Python OMG/LAM builder, uploads the resulting ZIP
-- to the public `avatars` bucket, upserts the avatar row and marks the job done.
--
-- Run after 0001..0005.

create table if not exists public.avatar_jobs (
  id uuid primary key default gen_random_uuid(),
  avatar_id text not null check (avatar_id ~ '^[a-z0-9][a-z0-9-]*$'),
  label text not null,
  subtitle text,
  mode text not null check (mode in ('hybrid-80k', 'lam-20k')),
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'error')),
  source_path text not null,
  published boolean not null default true,
  result_url text,
  error text,
  worker text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz
);

create index if not exists avatar_jobs_status_created_idx
  on public.avatar_jobs (status, created_at);

create index if not exists avatar_jobs_created_at_idx
  on public.avatar_jobs (created_at desc);

alter table public.avatar_jobs enable row level security;

drop policy if exists "Admins can manage avatar jobs" on public.avatar_jobs;
create policy "Admins can manage avatar jobs"
  on public.avatar_jobs
  for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

grant select, insert, update, delete on public.avatar_jobs to authenticated;
grant all on public.avatar_jobs to service_role;

-- Private source-portrait bucket. The worker uses the service role to download
-- the source image and removes it after a successful build.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'portraits',
  'portraits',
  false,
  10485760, -- 10 MB
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Admins can upload portraits" on storage.objects;
create policy "Admins can upload portraits"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'portraits' and public.is_admin());

drop policy if exists "Admins can read portraits" on storage.objects;
create policy "Admins can read portraits"
  on storage.objects
  for select
  to authenticated
  using (bucket_id = 'portraits' and public.is_admin());

drop policy if exists "Admins can update portraits" on storage.objects;
create policy "Admins can update portraits"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'portraits' and public.is_admin())
  with check (bucket_id = 'portraits' and public.is_admin());

drop policy if exists "Admins can delete portraits" on storage.objects;
create policy "Admins can delete portraits"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'portraits' and public.is_admin());
